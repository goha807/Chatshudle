const express = require('express');
const http = require('http');
const socketIO = require('socket.io');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const multer = require('multer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);
const io = socketIO(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key-change-in-production';

// In-memory storage (for production use a database like PostgreSQL/MongoDB)
const users = new Map();
const messages = [];
const privateMessages = [];
const publications = [];

// Email configuration
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS
  }
});

// Multer for file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = 'uploads/';
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    cb(null, `${Date.now()}-${file.originalname}`);
  }
});

const upload = multer({ 
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only images are allowed'));
    }
  }
});

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use('/uploads', express.static('uploads'));
app.use(express.static('public'));

// Generate verification code
function generateVerificationCode() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

// Send verification email
async function sendVerificationEmail(email, code) {
  const mailOptions = {
    from: process.env.EMAIL_USER,
    to: email,
    subject: 'Verification Code for Chat App',
    html: `
      <h1>Welcome to Chat App!</h1>
      <p>Your verification code is: <strong>${code}</strong></p>
      <p>This code will expire in 10 minutes.</p>
    `
  };
  
  try {
    await transporter.sendMail(mailOptions);
    return true;
  } catch (error) {
    console.error('Email error:', error);
    return false;
  }
}

// Routes
app.post('/api/register', async (req, res) => {
  const { email, password, name } = req.body;
  
  if (users.has(email)) {
    return res.status(400).json({ message: 'User already exists' });
  }
  
  const verificationCode = generateVerificationCode();
  const hashedPassword = await bcrypt.hash(password, 10);
  
  // Store user (not verified yet)
  users.set(email, {
    email,
    password: hashedPassword,
    name: name || email.split('@')[0],
    verified: false,
    verificationCode,
    isAdmin: email === process.env.ADMIN_EMAIL, // Set admin based on env variable
    createdAt: new Date()
  });
  
  // Send verification email
  const emailSent = await sendVerificationEmail(email, verificationCode);
  
  if (!emailSent) {
    users.delete(email);
    return res.status(500).json({ message: 'Failed to send verification email' });
  }
  
  res.json({ message: 'Registration successful. Please check your email for verification code.' });
});

app.post('/api/verify', (req, res) => {
  const { email, code } = req.body;
  const user = users.get(email);
  
  if (!user) {
    return res.status(404).json({ message: 'User not found' });
  }
  
  if (user.verified) {
    return res.status(400).json({ message: 'User already verified' });
  }
  
  if (user.verificationCode !== code) {
    return res.status(400).json({ message: 'Invalid verification code' });
  }
  
  user.verified = true;
  delete user.verificationCode;
  
  res.json({ message: 'Email verified successfully' });
});

app.post('/api/login', async (req, res) => {
  const { email, password } = req.body;
  const user = users.get(email);
  
  if (!user) {
    return res.status(404).json({ message: 'User not found' });
  }
  
  if (!user.verified) {
    return res.status(403).json({ message: 'Please verify your email first' });
  }
  
  const isValidPassword = await bcrypt.compare(password, user.password);
  if (!isValidPassword) {
    return res.status(401).json({ message: 'Invalid password' });
  }
  
  const token = jwt.sign(
    { email: user.email, isAdmin: user.isAdmin },
    JWT_SECRET,
    { expiresIn: '24h' }
  );
  
  res.json({
    message: 'Login successful',
    token,
    user: {
      email: user.email,
      name: user.name,
      isAdmin: user.isAdmin
    }
  });
});

app.post('/api/upload', upload.single('image'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: 'No file uploaded' });
  }
  
  const imageUrl = `${req.protocol}://${req.get('host')}/uploads/${req.file.filename}`;
  res.json({ imageUrl });
});

app.get('/api/users', (req, res) => {
  const userList = Array.from(users.values()).map(u => ({
    email: u.email,
    name: u.name,
    isAdmin: u.isAdmin
  }));
  res.json(userList);
});

app.get('/api/publications', (req, res) => {
  res.json(publications);
});

app.post('/api/publications', (req, res) => {
  const { content, imageUrl, author } = req.body;
  const publication = {
    id: uuidv4(),
    content,
    imageUrl,
    author,
    createdAt: new Date()
  };
  publications.unshift(publication);
  io.emit('new_publication', publication);
  res.json(publication);
});

// Socket.IO connection
io.on('connection', (socket) => {
  console.log('User connected:', socket.id);
  
  // Join chat room
  socket.on('join_chat', (userData) => {
    socket.join('general');
    socket.userData = userData;
    
    // Send chat history
    socket.emit('chat_history', messages.slice(-50));
    
    // Notify others
    socket.to('general').emit('user_joined', {
      name: userData.name,
      email: userData.email
    });
  });
  
  // Send message
  socket.on('send_message', (data) => {
    const message = {
      id: uuidv4(),
      ...data,
      timestamp: new Date()
    };
    messages.push(message);
    io.to('general').emit('receive_message', message);
  });
  
  // Private message
  socket.on('private_message', (data) => {
    const privateMsg = {
      id: uuidv4(),
      ...data,
      timestamp: new Date()
    };
    privateMessages.push(privateMsg);
    
    // Send to recipient if online
    const recipientSocket = Array.from(io.sockets.sockets.values()).find(
      s => s.userData && s.userData.email === data.to
    );
    
    if (recipientSocket) {
      recipientSocket.emit('receive_private_message', privateMsg);
    }
    
    socket.emit('private_message_sent', privateMsg);
  });
  
  // Typing indicator
  socket.on('typing', () => {
    if (socket.userData) {
      socket.to('general').emit('user_typing', {
        name: socket.userData.name
      });
    }
  });
  
  socket.on('stop_typing', () => {
    if (socket.userData) {
      socket.to('general').emit('user_stop_typing', {
        name: socket.userData.name
      });
    }
  });
  
  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.id);
    if (socket.userData) {
      socket.to('general').emit('user_left', {
        name: socket.userData.name
      });
    }
  });
});

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date() });
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
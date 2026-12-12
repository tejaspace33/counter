const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { Pool } = require("pg");
const { createClient } = require("redis");
const { createAdapter } = require("@socket.io/redis-adapter");

require("dotenv").config();

const app = express();
const server = http.createServer(app);

const API_PREFIX = "/api/socket-io";
const SOCKET_PATH = `${API_PREFIX}/socket.io`;

const allowedOrigins = (process.env.FRONTEND_ORIGIN || "")
  .split(",")
  .map((origin) => origin.trim().replace(/\/$/, ""))
  .filter(Boolean);

const isOriginAllowed = (origin) => {
  if (!origin) return true;
  if (allowedOrigins.length === 0) return true;

  return allowedOrigins.includes(origin.replace(/\/$/, ""));
};

// =========================
// CORS
// =========================

app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (isOriginAllowed(origin) && origin) {
    res.header("Access-Control-Allow-Origin", origin);
  }

  res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type,Authorization");
  res.header("Access-Control-Allow-Credentials", "true");

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

// Remove the Vercel function prefix before Express routing.
app.use((req, res, next) => {
  if (req.url === API_PREFIX) {
    req.url = "/";
  } else if (req.url.startsWith(`${API_PREFIX}/`)) {
    req.url = req.url.slice(API_PREFIX.length);
  }

  next();
});

app.use(express.json({ limit: "10mb" }));

// =========================
// DATABASE
// =========================

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.error("DATABASE_URL is missing");
}

const pool = databaseUrl
  ? new Pool({
      connectionString: databaseUrl,
      ssl: {
        rejectUnauthorized: false,
      },
    })
  : null;

if (pool) {
  pool.on("error", (error) => {
    console.error("PostgreSQL pool error:", error);
  });
}

const initDb = async () => {
  if (!pool) {
    throw new Error("DATABASE_URL is missing");
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS messages (
      id SERIAL PRIMARY KEY,
      room TEXT NOT NULL,
      senderName TEXT NOT NULL,
      text TEXT,
      file JSONB,
      time TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    ALTER TABLE messages
    ADD COLUMN IF NOT EXISTS message_id TEXT
  `);

  await pool.query(`
    ALTER TABLE messages
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'sent'
  `);

  console.log("PostgreSQL schema initialized");
};

// Reuse the initialization promise within each function instance.
const dbReady = initDb();

dbReady.catch((error) => {
  console.error("Database initialization failed:", error);
});

// =========================
// REDIS + SOCKET.IO
// =========================

const io = new Server(server, {
  path: SOCKET_PATH,

  cors: {
    origin: (origin, callback) => {
      callback(null, isOriginAllowed(origin));
    },
    methods: ["GET", "POST"],
    credentials: true,
  },

  transports: ["websocket"],
});

let redisReady = Promise.resolve();

if (process.env.REDIS_URL) {
  const pubClient = createClient({
    url: process.env.REDIS_URL,
  });

  const subClient = pubClient.duplicate();

  pubClient.on("error", (error) => {
    console.error("Redis publisher error:", error);
  });

  subClient.on("error", (error) => {
    console.error("Redis subscriber error:", error);
  });

  io.adapter(createAdapter(pubClient, subClient));

  redisReady = Promise.all([
    pubClient.connect(),
    subClient.connect(),
  ]);

  redisReady.catch((error) => {
    console.error("Redis connection failed:", error);
  });
} else {
  console.warn(
    "REDIS_URL missing. Cross-instance broadcasting will not work."
  );
}

// Wait until Redis is ready before accepting connections.
io.use(async (socket, next) => {
  try {
    await redisReady;
    next();
  } catch (error) {
    next(new Error("Redis connection unavailable"));
  }
});

// =========================
// ROOM USER TRACKING
// =========================

const roomUsers = new Map();
const socketRooms = new Map();

const updateRoomUserCount = (room) => {
  if (!room) return;

  const count = roomUsers.get(room)?.size || 0;

  io.to(room).emit("roomUserCount", count);
};

// =========================
// NORMALIZE MESSAGE
// =========================

const normalizeMessage = (row) => {
  const senderName =
    row.sendername ||
    row.senderName ||
    "Unknown";

  let file = row.file || null;

  if (file && typeof file === "string") {
    try {
      file = JSON.parse(file);
    } catch (error) {
      console.warn(
        "Failed to parse file JSON:",
        error.message
      );
    }
  }

  if (file && typeof file === "object") {
    file = {
      name: file.name || "file",
      type:
        file.type ||
        "application/octet-stream",
      dataUrl: file.dataUrl || null,
    };
  }

  return {
    id: row.message_id || row.id,
    senderName,
    text: row.text || "",
    file,
    time: row.time,
    status: row.status || "sent",
  };
};

// =========================
// SOCKET EVENTS
// =========================

io.on("connection", (socket) => {
  console.log("Socket connected:", socket.id);

  // JOIN ROOM
  socket.on("join", async (room) => {
    if (!room) return;

    try {
      await dbReady;

      // Remove previous room if switching rooms.
      const previousRoom = socketRooms.get(socket.id);

      if (previousRoom && previousRoom !== room) {
        socket.leave(previousRoom);

        const previousUsers = roomUsers.get(previousRoom);

        if (previousUsers) {
          previousUsers.delete(socket.id);

          if (previousUsers.size === 0) {
            roomUsers.delete(previousRoom);
          } else {
            updateRoomUserCount(previousRoom);
          }
        }
      }

      socket.join(room);

      if (!roomUsers.has(room)) {
        roomUsers.set(room, new Set());
      }

      roomUsers.get(room).add(socket.id);
      socketRooms.set(socket.id, room);

      updateRoomUserCount(room);

      console.log(
        `${socket.id} joined room: ${room}`
      );

      const result = await pool.query(
        `
          SELECT *
          FROM messages
          WHERE room = $1
          ORDER BY created_at ASC
        `,
        [room]
      );

      const history = result.rows.map(normalizeMessage);

      socket.emit("history", history);

      console.log(
        `Sent ${history.length} messages to ${socket.id}`
      );
    } catch (error) {
      console.error("Join room error:", error);
      socket.emit("history", []);
    }
  });

  // LEAVE ROOM
  socket.on("leave", (room) => {
    if (!room) return;

    socket.leave(room);

    const users = roomUsers.get(room);

    if (users) {
      users.delete(socket.id);

      if (users.size === 0) {
        roomUsers.delete(room);
      } else {
        updateRoomUserCount(room);
      }
    }

    if (socketRooms.get(socket.id) === room) {
      socketRooms.delete(socket.id);
    }

    console.log(
      `${socket.id} left room: ${room}`
    );
  });

  // SEND MESSAGE
  socket.on(
    "sendMessage",
    async ({ room, message } = {}) => {
      if (!room || !message) return;

      try {
        await dbReady;

        const fileParam = message.file
          ? JSON.stringify(message.file)
          : null;

        await pool.query(
          `
            INSERT INTO messages (
              message_id,
              room,
              senderName,
              text,
              file,
              time,
              status
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7)
          `,
          [
            String(message.id),
            room,
            message.senderName || "Unknown",
            message.text || null,
            fileParam,
            message.time,
            message.status || "sent",
          ]
        );

        console.log("Message saved:", message.id);

        io.to(room).emit("message", message);
      } catch (error) {
        console.error("Send message error:", error);

        socket.emit("messageError", {
          error: "Unable to send message",
        });
      }
    }
  );

  // MESSAGE SEEN
  socket.on(
    "messageSeen",
    async ({ room, messageId } = {}) => {
      if (!room || !messageId) return;

      try {
        await dbReady;

        await pool.query(
          `
            UPDATE messages
            SET status = 'seen'
            WHERE room = $1
            AND message_id = $2
          `,
          [room, String(messageId)]
        );

        io.to(room).emit("messageSeen", {
          messageId: String(messageId),
        });

        console.log("Message seen:", messageId);
      } catch (error) {
        console.error("Message seen error:", error);
      }
    }
  );

  // DISCONNECT
  socket.on("disconnect", (reason) => {
    const room = socketRooms.get(socket.id);

    if (room) {
      const users = roomUsers.get(room);

      if (users) {
        users.delete(socket.id);

        if (users.size === 0) {
          roomUsers.delete(room);
        } else {
          updateRoomUserCount(room);
        }
      }

      socketRooms.delete(socket.id);
    }

    console.log(
      "Socket disconnected:",
      socket.id,
      reason
    );
  });
});

// =========================
// CLEAR ROOM
// =========================

app.post("/clear-room", async (req, res) => {
  const room = req.body?.room;

  if (!room) {
    return res.status(400).json({
      error: "room is required",
    });
  }

  try {
    await dbReady;

    const result = await pool.query(
      `
        DELETE FROM messages
        WHERE room = $1
      `,
      [room]
    );

    io.to(room).emit("clearRoom");

    return res.json({
      room,
      cleared: true,
      deleted: result.rowCount,
    });
  } catch (error) {
    console.error("Clear room error:", error);

    return res.status(500).json({
      error: "Unable to clear room",
    });
  }
});

// =========================
// HEALTH ROUTES
// =========================

app.get("/", (req, res) => {
  res.send("Socket.IO server running");
});

app.get("/health", async (req, res) => {
  try {
    await dbReady;

    await pool.query("SELECT 1");

    res.json({
      status: "ok",
      database: "connected",
      socket: "ready",
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      database: "disconnected",
    });
  }
});

// Start directly when running outside a serverless function.
if (require.main === module) {
  const PORT = process.env.PORT || 3001;

  server.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
  });
}

// EXPORT SERVER FOR VERCEL
module.exports = server;

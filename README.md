# NO LOVE — Telegram Music & Video Board

Node.js 24, no npm packages needed.

## Setup
1. Get a token from @BotFather.
2. `yt-dlp` and `ffmpeg` are downloaded into `bin/` on first run (Linux/Windows).
3. Copy `.env.example` to `.env` and add your token.
4. Run `node bot.js` (or `npm start`). On a server: `pm2 start bot.js --name nolove`.

## Features
- Home / Explore / Library navigation
- Song and video search
- Now playing, Like, Previous/Next, Up next queue
- Liked songs and History (saved in db.json)
- Sent files are cached by Telegram file_id

Limit: the Bot API allows files up to 50MB.

## API commands
/help shows all commands. Send a song/video name OR a link (YouTube, Spotify, Instagram, TikTok, Facebook, etc.) and the bot sends the real audio/video file.
/ytmp3 /play /spotify -> audio, /ytmp4 /ytdl /aio -> video (link or name). AI: /gpt /chatgpt /gemini /prompt

## Speed / troubleshooting
- Search uses YouTube directly (cached), downloads ask all APIs at once; yt-dlp is only the last fallback.
- If YouTube blocks yt-dlp ("Sign in to confirm you're not a bot"): put an exported `cookies.txt` next to bot.js.
- Greeting time zone: add `TZ_NAME=Asia/Kolkata` to .env (default Asia/Dhaka).
- Add or remove download APIs in the `SOURCES` list in bot.js.

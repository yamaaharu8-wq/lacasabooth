const chokidar = require('chokidar'); // <-- Tambahkan ini
const { app: electronApp, BrowserWindow, ipcMain, session } = require('electron');
const gotTheLock = electronApp.requestSingleInstanceLock();
if (!gotTheLock) {
    electronApp.exit(0);
    process.exit(0);
}
const path = require('path');
const koffi = require('koffi');
const express = require('express');
const https = require('https');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const crypto = require('crypto');
if (!globalThis.crypto && crypto.webcrypto) {
    globalThis.crypto = crypto.webcrypto;
}
const { google } = require('googleapis');
const { autoUpdater } = require('electron-updater');


// 1. DEKLARASIKAN FOLDER AMAN UNTUK MENULIS DATA (AppData)
const userDataPath = electronApp.getPath('userData');
// =======================================================
// 🛡️ [POIN 3 PROFESIONAL] ATOMIC JSON WRITE & AUTO-BACKUP
// Mencegah pengaturan/voucher/template hilang saat PC mati mendadak!
// =======================================================
function atomicWriteJson(filePath, dataObj) {
    try {
        const jsonString = JSON.stringify(dataObj, null, 2);
        const tempPath = filePath + '.tmp';
        const backupPath = filePath + '.bak';

        // 1. Tulis ke file sementara (.tmp) terlebih dahulu
        fs.writeFileSync(tempPath, jsonString, 'utf8');

        // 2. Jika file asli sebelumnya ada & sehat, salin ke .bak sebagai cadangan
        if (fs.existsSync(filePath)) {
            try { fs.copyFileSync(filePath, backupPath); } catch (e) {}
        }

        // 3. Pindahkan .tmp menjadi file utama secara instan (Atomic Rename)
        fs.renameSync(tempPath, filePath);
        return true;
    } catch (err) {
        console.error(`❌ [ATOMIC WRITE ERROR] Gagal menulis ${path.basename(filePath)}:`, err.message);
        return false;
    }
}

function safeReadJson(filePath, fallbackObj = {}) {
    try {
        if (fs.existsSync(filePath)) {
            const raw = fs.readFileSync(filePath, 'utf8');
            if (raw && raw.trim().length > 0) {
                return JSON.parse(raw);
            }
        }
    } catch (err) {
        console.warn(`⚠️ [AUTO-RECOVERY] File ${path.basename(filePath)} rusak/corrupt, memulihkan dari cadangan (.bak)...`);
    }
    // Jika file utama corrupt karena mati listrik, pulihkan otomatis dari file .bak!
    const backupPath = filePath + '.bak';
    try {
        if (fs.existsSync(backupPath)) {
            const rawBak = fs.readFileSync(backupPath, 'utf8');
            const parsedBak = JSON.parse(rawBak);
            fs.writeFileSync(filePath, JSON.stringify(parsedBak, null, 2), 'utf8');
            console.log(`✅ [AUTO-RECOVERY] Berhasil memulihkan ${path.basename(filePath)} dari backup!`);
            return parsedBak;
        }
    } catch (e) {}
    return fallbackObj;
}
const watchFolder = path.join(userDataPath, 'hot_folder');
if (!fs.existsSync(watchFolder)) fs.mkdirSync(watchFolder, { recursive: true });

// 2. UBAH PATH DINAMIS MENGGUNAKAN userDataPath
const TOKEN_PATH = path.join(userDataPath, 'token.json');
const CREDENTIALS_PATH = path.join(userDataPath, 'oauth_credentials.json');

// --- [BARU] AUTO-COPY CREDENTIALS JSON DARI KEMASAN KE APPDATA KLIEN ---
// Cek mode production (isPackaged) vs mode development
const defaultCredentialsPath = electronApp.isPackaged 
    ? path.join(process.resourcesPath, 'oauth_credentials.json') 
    : path.join(__dirname, 'oauth_credentials.json');

// Jika di AppData belum ada, salin dari file bawaan installer
if (!fs.existsSync(CREDENTIALS_PATH)) {
    if (fs.existsSync(defaultCredentialsPath)) {
        try {
            fs.copyFileSync(defaultCredentialsPath, CREDENTIALS_PATH);
            console.log("✅ oauth_credentials.json bawaan berhasil disalin ke PC Klien.");
        } catch (err) {
            console.error("Gagal menyalin oauth_credentials bawaan:", err);
        }
    }
}
// ----------------------------------------------------------------------

const sharp = require('sharp');
sharp.cache(false);
sharp.concurrency(2);

const crashLogPath = path.join(userDataPath, 'app_crash.log');
function tulisLogCrash(kategori, pesan) {
    try {
        const baris = `[${new Date().toISOString()}] [${kategori}] ${pesan}\n`;
        fs.appendFileSync(crashLogPath, baris, 'utf8');
    } catch (_) {}
}
const multer = require('multer');
const { exec, spawn } = require('child_process');
const loadBaileys = require('./baileys_loader');
const pino = require('pino');
const waQrGenerator = require('qrcode');
const qrcode = require('qrcode-terminal');
const os = require('os'); 


// =======================================================
// SETUP GLOBAL GOOGLE OAUTH CLIENT
// =======================================================
let oauth2Client = null;


function initGoogleAuth() {
    try {
        if (fs.existsSync(CREDENTIALS_PATH)) {
            const fileContent = fs.readFileSync(CREDENTIALS_PATH, 'utf-8');
            const credentials = JSON.parse(fileContent);
            const keys = credentials.installed || credentials.web;
            
            oauth2Client = new google.auth.OAuth2(
            keys.client_id,
            keys.client_secret,
            'http://localhost:3000/api/auth-google-callback' 
        );
        console.log("🟢 Kredensial G-Drive berhasil dimuat secara global.");
        }
    } catch (error) {
        console.error("🔴 Gagal memuat oauth_credentials.json:", error.message);
    }
}
initGoogleAuth(); 

let uploadToDrive = null;
let createDriveFolder = null;
try {
    const driveModule = require('./drive_service');
    uploadToDrive = driveModule.uploadToDrive;
    createDriveFolder = driveModule.createDriveFolder;
} catch (e) {
    console.log("Info: Modul Google Drive belum tersedia.");
}
// =======================================================
// 1. INISIASI EXPRESS SERVER & FOLDER
// =======================================================
const expressApp = express();
const server = http.createServer(expressApp); 
const io = new Server(server, { cors: { origin: '*' } }); 

// 3. PISAHKAN FOLDER DINAMIS & FOLDER BAWAAN APLIKASI
// Dinamis (Bisa ditulis/diubah):
const uploadDir = path.join(userDataPath, 'uploads');
const tempDir = path.join(userDataPath, 'temp_uploads');
const frameDir = path.join(userDataPath, 'frames'); 
const settingsPath = path.join(userDataPath, 'settings.json');
const eventsPath = path.join(userDataPath, 'events.json');
const customAssetsDir = path.join(userDataPath, 'custom_assets');
if (!fs.existsSync(customAssetsDir)) fs.mkdirSync(customAssetsDir, { recursive: true });
// ---------------------------------------------------------
// ---------------------------------------------------------
// AUTO-COPY DATABASE FRAME KE APPDATA KLIEN
// ---------------------------------------------------------
const dbPath = path.join(userDataPath, 'database_frame.json');
const defaultDbPath = path.join(__dirname, 'database_frame.json');

// Jika klien belum punya database di PC-nya, sistem akan menyalin dari file bawaan
if (!fs.existsSync(dbPath)) {
    try {
        if (fs.existsSync(defaultDbPath)) {
            fs.copyFileSync(defaultDbPath, dbPath);
            console.log("✅ Database frame bawaan berhasil disalin ke PC Klien.");
        } else {
            // Jaga-jaga jika file asli terhapus, buat struktur kosong
            // [PERBAIKAN] Tambahkan slot "8": [] ke dalam kerangka dasar JSON
            // Jaga-jaga jika file asli terhapus, buat struktur kosong lengkap dengan slot 8
            fs.writeFileSync(dbPath, JSON.stringify({ "1": [], "2": [], "4": [], "6": [], "8": [], "news-1": [], "news-2": [], "news-3": [], "news-4": [] }, null, 4));
            console.log("⚠️ Database frame kosong baru dibuat.");
        }
    } catch (err) {
        console.error("Gagal menyalin database frame:", err);
    }
}

// ---------------------------------------------------------
// [BARU] AUTO-COPY FILE GAMBAR TEMPLATE KE APPDATA KLIEN
// ---------------------------------------------------------
const defaultFramesDir = path.join(__dirname, 'frames');

// Pastikan folder frames di AppData sudah ada sebelum mulai menyalin
if (!fs.existsSync(frameDir)) {
    fs.mkdirSync(frameDir, { recursive: true });
}

// Proses menyalin gambar satu per satu dari dalam installer ke PC klien
if (fs.existsSync(defaultFramesDir)) {
    const files = fs.readdirSync(defaultFramesDir);
    files.forEach(file => {
        const srcFile = path.join(defaultFramesDir, file);
        const destFile = path.join(frameDir, file);
        
        // Salin gambar HANYA jika file tersebut belum ada di PC klien
        if (!fs.existsSync(destFile)) {
            try {
                fs.copyFileSync(srcFile, destFile);
                console.log(`✅ Gambar template bawaan disalin: ${file}`);
            } catch (err) {
                console.error(`Gagal menyalin gambar ${file}:`, err);
            }
        }
    });
}
// ---------------------------------------------------------

// Bawaan (Hanya dibaca dari dalam asar):
const uiDir = path.join(__dirname, 'UI'); 
const assetsDir = path.join(uiDir, 'assets');
const thumbDir = path.join(uiDir, 'assets', 'thumbs');

// 4. HAPUS PEMBUATAN FOLDER UNTUK uiDir, assetsDir, dan thumbDir
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
if (!fs.existsSync(frameDir)) fs.mkdirSync(frameDir, { recursive: true });
if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
if (!fs.existsSync(settingsPath)) {
    const defaultSettings = {
        photobox: { sessionTimer: 300 },
        collage: { timer: 5, sessionTimer: 300, maxRetake: 3 },
        newspaper: { sessionTimer: 300, maxRetake: 0 },
        global: {
            theme: "theme-pop-art", // Tema default agar UI tidak rusak
            customIdleScreen: null,
            extraPrintPrice: 15000,
            cameraEngine: "canon",
            cameraPort: "",
            liveViewBrightness: 100,
            flashWorkaround: false,
            mirrorCamera: true,
            livePhotoEnabled: false,
            photoGifEnabled: false,
            cloudStorage: true,
            driveParentFolderId: "",
            printer4R: "",
            printerA4: ""
        },
        waMessage: "Halo dari Lacasaphoto! 📸\n\nTerima kasih sudah berfoto ria bersama kami. Berikut link foto kamu:\n\n🔗 {link}"
    };
    fs.writeFileSync(settingsPath, JSON.stringify(defaultSettings, null, 2));
    console.log("⚠️ File settings.json default baru dibuat.");
}
if (!fs.existsSync(eventsPath)) {
    fs.writeFileSync(eventsPath, JSON.stringify({ events: [] }, null, 2));
}

function getLocalIP() {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                return iface.address;
            }
        }
    }
    return '127.0.0.1';
}
// Middleware Express
expressApp.use(express.json({ limit: '50mb' }));
expressApp.use(express.urlencoded({ limit: '50mb', extended: true }));

// --- [PERBAIKAN URUTAN PRIORITAS FOLDER] ---
// 1. Baca folder custom (AppData) terlebih dahulu!
expressApp.use('/assets', express.static(customAssetsDir)); 

// 2. Jika tidak ada di custom, baru baca file bawaan dari folder UI
expressApp.use(express.static(uiDir)); 
expressApp.use('/uploads', express.static(uploadDir));
expressApp.use('/frames', express.static(frameDir));
expressApp.use('/assets', express.static(assetsDir));

const upload = multer({ dest: tempDir });

// Variabel Global
global.lastCaptureMode = 'wedding'; 
global.fotoWeddingTerbaru = null;
global.currentMirrorStatus = false;
let activeEvent = null; 

let activeSessionId = 'DEFAULT_SESSION';
// =======================================================
// 📱 RIWAYAT SESI TERAKHIR & HELPER PRE-CREATE FOLDER G-DRIVE
// =======================================================
const lastSessionPath = path.join(userDataPath, 'last_session.json');
const sessionLinksPath = path.join(userDataPath, 'session_links.json');

function simpanLinkSesi(sessionId, driveLink, fileUrl = '', extra = {}) {
    if (!sessionId || !driveLink || driveLink === 'processing') return;
    try {
        const map = safeReadJson(sessionLinksPath, {});
        const prev = map[sessionId] || {};
        map[sessionId] = {
            id: sessionId,
            sessionId,
            label: extra.label || prev.label || sessionId,
            driveLink,
            fileUrl: fileUrl || prev.fileUrl || '',
            photoCount: extra.photoCount || prev.photoCount || 1,
            type: extra.type || prev.type || 'session',
            updatedAt: Date.now()
        };
        const keys = Object.keys(map);
        if (keys.length > 1000) {
            keys.sort((a, b) => (map[a].updatedAt || 0) - (map[b].updatedAt || 0));
            keys.slice(0, keys.length - 1000).forEach(k => delete map[k]);
        }
        atomicWriteJson(sessionLinksPath, map);
        if (typeof io !== 'undefined') io.emit('qr-history-updated');
    } catch (_) {}
}

function simpanSesiTerakhir(patchObj) {
    try {
        const current = safeReadJson(lastSessionPath, {});
        const updated = { ...current, ...patchObj, updatedAt: Date.now() };
        atomicWriteJson(lastSessionPath, updated);
        if (updated.sessionId && updated.driveLink && updated.driveLink.startsWith('https://')) {
            simpanLinkSesi(updated.sessionId, updated.driveLink, updated.fileUrl);
        }
    } catch (_) {}
}

expressApp.get('/api/last-session', (req, res) => {
    try {
        const data = safeReadJson(lastSessionPath, null);
        if (!data || !data.fileUrl) {
            return res.json({ success: false, message: 'Belum ada sesi selesai.' });
        }
        res.json({ success: true, session: data });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

async function buatSubfolderSesiDrive(folderName, parentFolderId) {
    if (!oauth2Client || !fs.existsSync(TOKEN_PATH)) return null;
    const tokens = safeReadJson(TOKEN_PATH, null);
    if (!tokens) return null;
    oauth2Client.setCredentials(tokens);

    const drive = google.drive({ version: 'v3', auth: oauth2Client });
    const folderMeta = {
        name: folderName,
        mimeType: 'application/vnd.google-apps.folder',
        ...(parentFolderId ? { parents: [parentFolderId] } : {})
    };

    const createRes = await Promise.race([
        drive.files.create({ resource: folderMeta, fields: 'id' }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout buat folder Drive')), 6000))
    ]);

    const newFolderId = createRes?.data?.id;
    if (!newFolderId) return null;

    try {
        await drive.permissions.create({
            fileId: newFolderId,
            requestBody: { role: 'reader', type: 'anyone' }
        });
    } catch (_) {}

    return {
        id: newFolderId,
        link: `https://drive.google.com/drive/folders/${newFolderId}`
    };
}

async function buatBufferQrOverlay(qrUrl, canvasW, canvasH, cfgGlobal = {}, templateQrSlot = null) {
    const hasCustomSlot = Boolean(
        templateQrSlot &&
        typeof templateQrSlot.x === 'number' &&
        typeof templateQrSlot.y === 'number' &&
        typeof templateQrSlot.size === 'number' &&
        templateQrSlot.size >= 40
    );

    const pickHex = (val, fallback) => (/^#[0-9a-fA-F]{6}$/.test(val || '') ? val : fallback);

    const qrColor = pickHex(
        hasCustomSlot && templateQrSlot.color ? templateQrSlot.color : cfgGlobal.printQrColor,
        '#1e293b'
    );
    const bgTransparent = (hasCustomSlot && typeof templateQrSlot.bgTransparent === 'boolean')
        ? templateQrSlot.bgTransparent
        : (cfgGlobal.printQrBgTransparent === true);
    const qrBgColor = pickHex(
        hasCustomSlot && templateQrSlot.bgColor ? templateQrSlot.bgColor : cfgGlobal.printQrBgColor,
        '#ffffff'
    );
    const rawOpacity = (hasCustomSlot && templateQrSlot.opacity !== undefined)
        ? parseInt(templateQrSlot.opacity)
        : parseInt(cfgGlobal.printQrOpacity);
    const opacityPct = Math.max(25, Math.min(100, isNaN(rawOpacity) ? 90 : rawOpacity));
    const opacityFloat = (opacityPct / 100).toFixed(2);

    let qrPx, left, top;

    if (hasCustomSlot) {
        qrPx = Math.max(64, Math.min(Math.min(canvasW, canvasH), Math.round(templateQrSlot.size)));
        left = Math.max(0, Math.min(canvasW - qrPx, Math.round(templateQrSlot.x)));
        top = Math.max(0, Math.min(canvasH - qrPx, Math.round(templateQrSlot.y)));
    } else {
        // Fallback otomatis untuk template lama yang belum pernah diatur posisi QR-nya
        const sizePct = Math.max(8, Math.min(22, parseInt(cfgGlobal.printQrSizePct) || 13));
        qrPx = Math.max(96, Math.min(420, Math.round(canvasW * (sizePct / 100))));
        const margin = Math.round(canvasW * 0.03);
        left = Math.max(0, canvasW - qrPx - margin);
        top = Math.max(0, canvasH - qrPx - margin);
    }

    const rawSvg = await waQrGenerator.toString(qrUrl, {
        type: 'svg',
        margin: bgTransparent ? 0 : 2,
        errorCorrectionLevel: 'M',
        color: {
            dark: qrColor,
            light: bgTransparent ? '#00000000' : qrBgColor
        }
    });

    const styledSvg = rawSvg
        .replace('<svg ', `<svg width="${qrPx}" height="${qrPx}" `)
        .replace(/(<svg[^>]*>)/, `$1<g opacity="${opacityFloat}">`)
        .replace('</svg>', '</g></svg>');

    const qrBuf = await sharp(Buffer.from(styledSvg)).png().toBuffer();

    return { input: qrBuf, left, top };
}

// =======================================================
// 2. 🤖 SISTEM WHATSAPP BOT LOKAL (BAILEYS - TANPA CHROME)
// =======================================================
const waSessionPath = path.join(userDataPath, 'wa_baileys_auth');
const waVersionCachePath = path.join(userDataPath, 'wa_version_cache.json');
const oldWaSessionPath = path.join(userDataPath, 'wa_session');
let waClient = null;
let waBotStatus = 'STARTING';
let waBotQr = '';
let waBotQrImage = '';
let isWaInitializing = false;
let isManualWaLogout = false;
let waReconnectTimer = null;
let waReconnectAttempt = 0;
let waBotLastError = '';

function tutupSocketWaLama() {
    try {
        if (waClient) {
            waClient.ev.removeAllListeners('connection.update');
            waClient.ev.removeAllListeners('creds.update');
            try { waClient.ws?.close(); } catch (_) {}
            try { waClient.end(undefined); } catch (_) {}
            waClient = null;
        }
    } catch (_) {}
}

function matikanBotWaSafely() {
    isManualWaLogout = true;
    if (waReconnectTimer) { clearTimeout(waReconnectTimer); waReconnectTimer = null; }
    tutupSocketWaLama();
}

function jadwalkanReconnectWa(delayMs = null) {
    if (isManualWaLogout) return;
    if (waReconnectTimer) clearTimeout(waReconnectTimer);
    waReconnectAttempt++;
    const backoff = delayMs !== null
        ? delayMs
        : Math.min(20000, Math.round(3000 * Math.pow(1.4, Math.min(waReconnectAttempt, 6))));
    waReconnectTimer = setTimeout(() => nyalakanMesinWa(), backoff);
}

async function nyalakanMesinWa() {
    if (isWaInitializing || isManualWaLogout) return;
    isWaInitializing = true;
    if (waReconnectTimer) { clearTimeout(waReconnectTimer); waReconnectTimer = null; }

    try {
        tutupSocketWaLama();
     const rawBaileys = await loadBaileys();
     const baileys = (rawBaileys && rawBaileys.useMultiFileAuthState) ? rawBaileys : (rawBaileys?.default || rawBaileys);
     const makeWASocket = typeof baileys.makeWASocket === 'function'
         ? baileys.makeWASocket
         : (typeof rawBaileys?.default === 'function' ? rawBaileys.default : baileys.default);
     const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers } = baileys;
        if (!fs.existsSync(waSessionPath)) fs.mkdirSync(waSessionPath, { recursive: true });
        const { state, saveCreds } = await useMultiFileAuthState(waSessionPath);

        // Pakai cache versi terbaru agar tidak pernah jatuh ke versi jadul saat internet lambat
        const cachedVer = safeReadJson(waVersionCachePath, null);
        let version = Array.isArray(cachedVer) ? cachedVer : [2, 3000, 1027934701];
        try {
            const latest = await fetchLatestBaileysVersion();
            if (latest && Array.isArray(latest.version)) {
                version = latest.version;
                atomicWriteJson(waVersionCachePath, version);
            }
        } catch (e) {
            console.warn("⚠️ [WA] Gagal cek versi terbaru, memakai versi cache:", version.join('.'));
        }

       const sock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }),
            browser: Browsers.windows('Chrome'),
            printQRInTerminal: false,
            syncFullHistory: false,
            markOnlineOnConnect: false,
            generateHighQualityLinkPreview: false,
            getMessage: async () => undefined,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 45000,
            keepAliveIntervalMs: 25000,
            retryRequestDelayMs: 2000,
            shouldIgnoreJid: (jid) => jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@newsletter')
        });
        waClient = sock;

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            // Abaikan event dari socket lama yang sudah diganti
            if (waClient !== sock || isManualWaLogout) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
    console.log('📲 [WA BAILEYS] QR Code baru tersedia! Silakan scan di Dashboard.');
    waBotStatus = 'QR_READY';
    waBotQr = qr;
    waBotLastError = '';
    waReconnectAttempt = 0;
                try {
                    waBotQrImage = await waQrGenerator.toDataURL(qr, { errorCorrectionLevel: 'M', margin: 2, width: 240 });
                } catch (_) { waBotQrImage = ''; }
            }

            if (connection === 'open') {
                console.log('✅ [WA BAILEYS] Bot WhatsApp Terhubung & Siap Digunakan!');
                waBotStatus = 'READY';
                waBotQr = '';
                waBotQrImage = '';
                waReconnectAttempt = 0;
                waBotLastError = '';
            }

            if (connection === 'close') {
    const errObj = lastDisconnect?.error;
    const statusCode = errObj?.output?.statusCode;
    const errMsg = errObj?.message || (errObj ? String(errObj) : 'Koneksi terputus');
    waBotLastError = `Kode ${statusCode || 'net'}: ${errMsg}`;
    console.log(`⚠️ [WA BAILEYS] Putus (${waBotLastError})`);

    tutupSocketWaLama();

    if (statusCode === DisconnectReason.loggedOut || statusCode === 405) {
        waBotStatus = 'STARTING';
        waBotQr = '';
        waBotQrImage = '';
        try { if (fs.existsSync(waVersionCachePath)) fs.unlinkSync(waVersionCachePath); } catch (_) {}
        if (statusCode === DisconnectReason.loggedOut) {
            try { fs.rmSync(waSessionPath, { recursive: true, force: true }); } catch (_) {}
        }
        jadwalkanReconnectWa(2500);
    } else if (statusCode === DisconnectReason.restartRequired) {
        waBotStatus = 'AUTHENTICATED';
        waReconnectAttempt = 0;
        jadwalkanReconnectWa(800);
    } else if (statusCode === DisconnectReason.connectionReplaced || statusCode === 440) {
        waBotStatus = 'STARTING';
        jadwalkanReconnectWa(10000);
    } else {
        waBotStatus = 'STARTING';
        jadwalkanReconnectWa();
    }
}
        });
    } catch (err) {
    waBotLastError = err.message || String(err);
    console.error("❌ [WA BAILEYS ERROR]:", err.stack || err.message);
    tulisLogCrash('WA_INIT_ERROR', err.stack || err.message);
    waBotStatus = 'STARTING';
    jadwalkanReconnectWa();
} finally {
        isWaInitializing = false;
    }
}

nyalakanMesinWa();

expressApp.get('/api/wa-status', (req, res) => {
    res.json({ status: waBotStatus, qr: waBotQr, qrImage: waBotQrImage, lastError: waBotLastError });
});


expressApp.post('/api/wa-logout', async (req, res) => {
    console.log("🔄 [WA BAILEYS] Memproses Reset & Pembersihan Sesi WA...");
    isManualWaLogout = true;
    waBotStatus = 'STARTING';
    waBotQr = '';
    waBotQrImage = '';
    waBotLastError = '';
try { if (fs.existsSync(waVersionCachePath)) fs.unlinkSync(waVersionCachePath); } catch (_) {}
    waReconnectAttempt = 0;
    if (waReconnectTimer) { clearTimeout(waReconnectTimer); waReconnectTimer = null; }

    try {
        if (waClient) await waClient.logout().catch(() => {});
    } catch (_) {}
    tutupSocketWaLama();

    [waSessionPath, oldWaSessionPath].forEach(dir => {
        if (fs.existsSync(dir)) {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
        }
    });

    setTimeout(() => {
        isManualWaLogout = false;
        isWaInitializing = false;
        nyalakanMesinWa();
    }, 1200);

    res.json({ success: true });
});
// =======================================================
// 3. 🔌 INISIALISASI MESIN CANON EDSDK & LIVE VIEW
// =======================================================
const sdkPath = path.join(__dirname, 'sdk', 'EDSDK.dll').replace('app.asar', 'app.asar.unpacked');
koffi.alias('EdsError', 'uint32');
const EdsBaseRef = koffi.pointer('EdsBaseRef', koffi.opaque());
const EdsCapacity = koffi.struct('EdsCapacity', { numberOfFreeClusters: 'int32', bytesPerSector: 'int32', reset: 'int32' });
const EdsObjectEventHandler = koffi.proto('EdsError EdsObjectEventHandler(uint32 inEvent, EdsBaseRef inRef, void* inContext)');
const EdsStateEventHandler = koffi.proto('EdsError EdsStateEventHandler(uint32 inEvent, uint32 inEventData, void* inContext)');

let isEdsdkAvailable = false;
let EdsInitializeSDK, EdsGetCameraList, EdsGetChildCount, EdsGetChildAtIndex, EdsOpenSession;
let EdsSendCommand, EdsSetPropertyData, EdsGetPropertyData, EdsSetPropertyDataUInt32, EdsGetPropertyDataUInt32;
let EdsSendStatusCommand, EdsSetCapacity, EdsCreateFileStream, EdsDownload, EdsDownloadComplete;
let EdsGetDirectoryItemInfo, EdsRelease, EdsCreateMemoryStream, EdsCreateEvfImageRef, EdsDownloadEvfImage;
let EdsGetPointer, EdsGetLength, EdsSetObjectEventHandler, EdsSetCameraStateEventHandler, EdsTerminateSDK, EdsCloseSession, EdsGetEvent, EdsGetDeviceInfo;

try {
    const edsdk = koffi.load(sdkPath);
    EdsInitializeSDK = edsdk.func('EdsError EdsInitializeSDK()');
    EdsGetCameraList = edsdk.func('EdsError EdsGetCameraList(_Out_ EdsBaseRef* outCameraListRef)');
    EdsGetChildCount = edsdk.func('EdsError EdsGetChildCount(EdsBaseRef inRef, _Out_ uint32* outCount)');
    EdsGetChildAtIndex = edsdk.func('EdsError EdsGetChildAtIndex(EdsBaseRef inRef, int32 inIndex, _Out_ EdsBaseRef* outChildRef)');
    EdsOpenSession = edsdk.func('EdsError EdsOpenSession(EdsBaseRef inCameraRef)');
    EdsSendCommand = edsdk.func('EdsError EdsSendCommand(EdsBaseRef inCameraRef, uint32 inCommand, int32 inParam)');
    EdsSetPropertyData = edsdk.func('EdsError EdsSetPropertyData(EdsBaseRef inRef, uint32 inPropertyID, int32 inParam, uint32 inPropertySize, void* inPropertyData)');
    EdsGetPropertyData = edsdk.func('EdsError EdsGetPropertyData(EdsBaseRef inRef, uint32 inPropertyID, int32 inParam, uint32 inPropertySize, void* outPropertyData)');
    EdsSetPropertyDataUInt32 = edsdk.func('EdsError EdsSetPropertyData(EdsBaseRef inRef, uint32 inPropertyID, int32 inParam, uint32 inPropertySize, uint32* inPropertyData)');
    EdsGetPropertyDataUInt32 = edsdk.func('EdsError EdsGetPropertyData(EdsBaseRef inRef, uint32 inPropertyID, int32 inParam, uint32 inPropertySize, _Out_ uint32* outPropertyData)');
    EdsSendStatusCommand = edsdk.func('EdsError EdsSendStatusCommand(EdsBaseRef inCameraRef, uint32 inStatusCommand, int32 inParam)');
    EdsSetCapacity = edsdk.func('EdsError EdsSetCapacity(EdsBaseRef inCameraRef, EdsCapacity inCapacity)');
    EdsCreateFileStream = edsdk.func('EdsError EdsCreateFileStream(const char* inFileName, int32 inCreateDisposition, int32 inDesiredAccess, _Out_ EdsBaseRef* outStream)');
   EdsDownload = edsdk.func('EdsError EdsDownload(EdsBaseRef inDirItemRef, uint64 inReadSize, EdsBaseRef inStream)');
    EdsDownloadComplete = edsdk.func('EdsError EdsDownloadComplete(EdsBaseRef inDirItemRef)');
    EdsGetDirectoryItemInfo = edsdk.func('EdsError EdsGetDirectoryItemInfo(EdsBaseRef inDirItemRef, _Out_ void* outDirItemInfo)');
    EdsRelease = edsdk.func('uint32 EdsRelease(EdsBaseRef inRef)');
    EdsCreateMemoryStream = edsdk.func('EdsError EdsCreateMemoryStream(uint32 inBufferSize, _Out_ EdsBaseRef* outStream)');
    EdsCreateEvfImageRef = edsdk.func('EdsError EdsCreateEvfImageRef(EdsBaseRef inStream, _Out_ EdsBaseRef* outEvfImageRef)');
    EdsDownloadEvfImage = edsdk.func('EdsError EdsDownloadEvfImage(EdsBaseRef inCameraRef, EdsBaseRef inEvfImageRef)');
    EdsGetPointer = edsdk.func('EdsError EdsGetPointer(EdsBaseRef inStream, _Out_ void** outPointer)');
    EdsGetLength = edsdk.func('EdsError EdsGetLength(EdsBaseRef inStream, _Out_ uint32* outLength)');
    EdsSetObjectEventHandler = edsdk.func('EdsError EdsSetObjectEventHandler(EdsBaseRef inCameraRef, uint32 inEvent, EdsObjectEventHandler* inObjectEventHandler, void* inContext)');
    EdsTerminateSDK = edsdk.func('EdsError EdsTerminateSDK()');
    EdsCloseSession = edsdk.func('EdsError EdsCloseSession(EdsBaseRef inCameraRef)');
    EdsGetEvent = edsdk.func('EdsError EdsGetEvent()');
    EdsGetDeviceInfo = edsdk.func('EdsError EdsGetDeviceInfo(EdsBaseRef inCameraRef, _Out_ void* outDeviceInfo)');
    EdsSetCameraStateEventHandler = edsdk.func('EdsError EdsSetCameraStateEventHandler(EdsBaseRef inCameraRef, uint32 inEvent, EdsStateEventHandler* inStateEventHandler, void* inContext)');
    isEdsdkAvailable = true;
} catch (sdkErr) {
    console.warn("⚠️ [CANON EDSDK] Gagal memuat EDSDK.dll (Mode Webcam/Sony/Nikon tetap berjalan normal):", sdkErr.message);
}

const kEdsCameraCommand_TakePicture = 0x00000000;
let activeCamera = null;
let canonCameraRefs = [null, null];
let canonCameraMeta = [null, null]; // Menyimpan { model, serial, portName } untuk tiap slot (1 & 2)
let currentActiveCameraSlot = 1;
let latestLvBuffer = null;
let lvInterval = null;
let isEdsdkInitialized = false;
let canonUsingDccFallback = false;
let lastCanonDiagMsg = "";

// Pompa event EDSDK setiap 80ms agar semua seri Canon (7D, 5D, hingga EOS R) selalu responsif
setInterval(() => {
    if (isEdsdkAvailable && isEdsdkInitialized && typeof EdsGetEvent === 'function') {
        try { EdsGetEvent(); } catch (_) {}
    }
}, 80);

const kEdsCameraCommand_ExtendShutDownTimer = 0x00000001;
const kEdsPropID_BodyIDEx = 0x00000015; // Nomor seri unik bodi kamera Canon
let wasLvActiveBeforeDisconnect = false;
let canonNeedsReinit = false;
let lvConsecutiveFatalErr = 0;

function bacaDeviceInfoCanon(camRef) {
    let portName = '';
    let model = 'Canon EOS';
    try {
        if (typeof EdsGetDeviceInfo === 'function') {
            const devInfo = Buffer.alloc(600);
            if (EdsGetDeviceInfo(camRef, devInfo) === 0) {
                portName = devInfo.subarray(0, 256).toString('utf8').split('\0')[0].trim();
                const desc = devInfo.subarray(256, 512).toString('utf8').split('\0')[0].trim();
                if (desc) model = desc;
            }
        }
    } catch (_) {}
    return { portName, model };
}

function bacaSerialCanon(camRef) {
    try {
        const snBuf = Buffer.alloc(64);
        if (EdsGetPropertyData(camRef, kEdsPropID_BodyIDEx, 0, 64, snBuf) === 0) {
            const sn = snBuf.toString('utf8').split('\0')[0].trim();
            if (sn && sn.length >= 3) return sn;
        }
    } catch (_) {}
    return '';
}

function tanganiKameraPutus(alasan = 'Koneksi USB terputus') {
    if (!activeCamera && !lvInterval && !canonCameraRefs[0] && !canonCameraRefs[1]) return;
    console.warn(`⚠️ [CANON DISCONNECT] ${alasan} — membersihkan sesi...`);
    wasLvActiveBeforeDisconnect = (lvInterval !== null);
    if (lvInterval) { clearInterval(lvInterval); lvInterval = null; }
    latestLvBuffer = null;
    canonCameraRefs.forEach((ref) => {
        if (ref) { try { EdsRelease(ref); } catch (_) {} }
    });
    activeCamera = null;
    canonCameraRefs = [null, null];
    canonCameraMeta = [null, null];
    canonNeedsReinit = true;
    io.emit('camera-watchdog-status', { connected: false, reason: alasan });
}

const callbackStatusKamera = koffi.register((inEvent, inEventData, inContext) => {
    if (inEvent === 0x00000303) {
        // Perpanjang timer anti-tidur untuk SEMUA kamera Canon yang tersambung (Slot 1 & Slot 2)
        canonCameraRefs.forEach((ref) => {
            if (ref) {
                try { EdsSendCommand(ref, kEdsCameraCommand_ExtendShutDownTimer, 0); } catch (_) {}
            }
        });
    } else if (inEvent === 0x00000301) {
        // Salah satu kamera mati atau kabel USB terlepas -> tunda 50ms agar aman di luar thread DLL
        setTimeout(() => tanganiKameraPutus('Kamera mati / kabel USB terlepas'), 50);
    }
    return 0;
}, koffi.pointer(EdsStateEventHandler));

// Keep-Alive setiap 30 detik untuk SEMUA unit Canon (Slot 1 & Slot 2 agar yang standby tidak tidur)
setInterval(() => {
    if (!isEdsdkAvailable || !isEdsdkInitialized) return;
    canonCameraRefs.forEach((ref, idx) => {
        if (!ref) return;
        // Jangan ganggu kamera yang sedang streaming Live View aktif
        if (lvInterval !== null && ref === activeCamera) return;
        try {
            const err = EdsSendCommand(ref, kEdsCameraCommand_ExtendShutDownTimer, 0);
            if (err === 0x00000007 || err === 0x00000061 || err === 0x00002003) {
                if (ref === activeCamera) {
                    tanganiKameraPutus(`Keep-alive Kamera #${idx + 1} gagal (0x${err.toString(16)})`);
                } else {
                    console.warn(`⚠️ [CANON #${idx + 1} STANDBY] Putus (0x${err.toString(16)}), membersihkan slot...`);
                    try { EdsRelease(ref); } catch (_) {}
                    canonCameraRefs[idx] = null;
                    canonCameraMeta[idx] = null;
                }
            }
        } catch (_) {}
    });
}, 30000);

function hubungkanKamera(forceReinit = false, targetSlot = null) {
    if (!isEdsdkAvailable) {
        lastCanonDiagMsg = "EDSDK.dll tidak dapat dimuat di Windows ini.";
        return false;
    }
    console.log("🔌 Mencari kamera Canon via USB (Universal Dual EDSDK)...");
    lastCanonDiagMsg = "";

    try {
        if (forceReinit && isEdsdkInitialized) {
            try { stopLiveView(); } catch (_) {}
            canonCameraRefs.forEach((ref) => {
                if (ref) {
                    try { EdsCloseSession(ref); } catch (_) {}
                    try { EdsRelease(ref); } catch (_) {}
                }
            });
            activeCamera = null;
            canonCameraRefs = [null, null];
            canonCameraMeta = [null, null];
            try { EdsTerminateSDK(); } catch (_) {}
            isEdsdkInitialized = false;
        }

        if (!isEdsdkInitialized) {
            const initErr = EdsInitializeSDK();
            if (initErr !== 0) {
                lastCanonDiagMsg = `EdsInitializeSDK gagal (0x${initErr.toString(16)})`;
                console.log(`❌ ${lastCanonDiagMsg}`);
                return false;
            }
            isEdsdkInitialized = true;
        }

        if (typeof EdsGetEvent === 'function') {
            try { EdsGetEvent(); } catch (_) {}
        }

        let cameraList = [null];
        const listErr = EdsGetCameraList(cameraList);
        if (listErr !== 0 || !cameraList[0]) {
            lastCanonDiagMsg = `EdsGetCameraList gagal (0x${listErr.toString(16)})`;
            return false;
        }

        let count = [0];
        EdsGetChildCount(cameraList[0], count);

        if (count[0] === 0) {
            EdsRelease(cameraList[0]);
            activeCamera = null;
            canonCameraRefs = [null, null];
            canonCameraMeta = [null, null];
            lastCanonDiagMsg = "EDSDK tidak melihat kamera (Count = 0).";
            console.log("⚠️ Tidak ada kamera Canon terdeteksi di jalur EDSDK.");
            return false;
        }

        console.log(`📸 Terdeteksi ${count[0]} unit Kamera Canon di USB.`);
        const dbSet = safeReadJson(settingsPath, {});
        const savedSn1 = dbSet.global?.canonBodySerial1 || '';
        const savedSn2 = dbSet.global?.canonBodySerial2 || '';

        // Kumpulkan kamera yang belum terbuka berdasarkan szPortName (unik per USB, aman untuk 2 seri sama)
        const openedPorts = new Set(canonCameraMeta.filter(Boolean).map(m => m.portName).filter(Boolean));
        const newlyOpened = [];

        for (let i = 0; i < Math.min(count[0], 2); i++) {
            let cam = [null];
            if (EdsGetChildAtIndex(cameraList[0], i, cam) !== 0 || !cam[0]) continue;

            const info = bacaDeviceInfoCanon(cam[0]);
            if (info.portName && openedPorts.has(info.portName)) {
                // Kamera pada port USB ini sudah terbuka sesinya -> lepas handle duplikat
                EdsRelease(cam[0]);
                continue;
            }

            let openErr = -1;
            for (let attempt = 0; attempt < 3; attempt++) {
                openErr = EdsOpenSession(cam[0]);
                if (openErr === 0) break;
                if (typeof EdsGetEvent === 'function') { try { EdsGetEvent(); } catch (_) {} }
            }

            if (openErr === 0) {
                const serial = bacaSerialCanon(cam[0]) || info.portName || `UNIT-${i + 1}`;

                try { EdsSendStatusCommand(cam[0], 1, 0); } catch (_) {} // UIUnLock
                EdsSetObjectEventHandler(cam[0], 0x0200, callbackPenarikFoto, null);
                if (typeof EdsSetCameraStateEventHandler === 'function') {
                    EdsSetCameraStateEventHandler(cam[0], 0x00000300, callbackStatusKamera, null);
                }
                try { EdsSendCommand(cam[0], kEdsCameraCommand_ExtendShutDownTimer, 0); } catch (_) {}
                const saveTo = Buffer.alloc(4); saveTo.writeUInt32LE(2, 0);
                EdsSetPropertyData(cam[0], 0x0000000b, 0, 4, saveTo);
                const kapasitasPC = { numberOfFreeClusters: 0x7FFFFFFF, bytesPerSector: 512, reset: 1 };
                EdsSetCapacity(cam[0], kapasitasPC);

                newlyOpened.push({
                    ref: cam[0],
                    meta: { model: info.model, serial, portName: info.portName }
                });
                console.log(`✅ Sesi Canon dibuka: ${info.model} | SN/ID: ${serial} | Port: ${info.portName || '-'}`);
            } else {
                lastCanonDiagMsg = `EdsOpenSession unit #${i + 1} ditolak (0x${openErr.toString(16)}) — pastikan EOS Utility / EOS Webcam Utility tidak aktif.`;
                console.warn(`⚠️ ${lastCanonDiagMsg}`);
                EdsRelease(cam[0]);
            }
        }
        EdsRelease(cameraList[0]);

        // Cocokkan penempatan Slot 1 & Slot 2 berdasarkan Serial Number tersimpan agar 2 Canon seri sama tidak tertukar!
        if (newlyOpened.length === 2 && !canonCameraRefs[0] && !canonCameraRefs[1]) {
            if (savedSn1 && newlyOpened[1].meta.serial === savedSn1) {
                newlyOpened.reverse();
            } else if (savedSn2 && newlyOpened[0].meta.serial === savedSn2) {
                newlyOpened.reverse();
            }
        }

        newlyOpened.forEach(({ ref, meta }) => {
            if (!canonCameraRefs[0] && (!savedSn2 || meta.serial !== savedSn2 || canonCameraRefs[1])) {
                canonCameraRefs[0] = ref;
                canonCameraMeta[0] = meta;
            } else if (!canonCameraRefs[1]) {
                canonCameraRefs[1] = ref;
                canonCameraMeta[1] = meta;
            } else if (!canonCameraRefs[0]) {
                canonCameraRefs[0] = ref;
                canonCameraMeta[0] = meta;
            }
        });

        // Simpan identitas Serial Number kedua bodi ke settings.json (sekali saja saat berubah)
        if (canonCameraMeta[0] && canonCameraMeta[1]) {
            if (savedSn1 !== canonCameraMeta[0].serial || savedSn2 !== canonCameraMeta[1].serial) {
                if (!dbSet.global) dbSet.global = {};
                dbSet.global.canonBodySerial1 = canonCameraMeta[0].serial;
                dbSet.global.canonBodySerial2 = canonCameraMeta[1].serial;
                atomicWriteJson(settingsPath, dbSet);
            }
        }

        const slotPilihan = targetSlot || (dbSet.global?.activeCameraSlot ? parseInt(dbSet.global.activeCameraSlot) : 1);
        currentActiveCameraSlot = slotPilihan;

        const bothCanon = (dbSet.global?.dualCameraEnabled === true &&
            (dbSet.global?.cameraEngine || 'canon') === 'canon' &&
            (dbSet.global?.cameraEngine2 || '') === 'canon');

        if (bothCanon && slotPilihan === 2 && canonCameraRefs[1]) {
            activeCamera = canonCameraRefs[1];
            detectedCameraModelName = `${canonCameraMeta[1]?.model || 'Canon EOS'} (#2)`;
        } else if (canonCameraRefs[0]) {
            activeCamera = canonCameraRefs[0];
            detectedCameraModelName = canonCameraMeta[0]?.model || 'Canon EOS';
        } else if (canonCameraRefs[1]) {
            activeCamera = canonCameraRefs[1];
            detectedCameraModelName = canonCameraMeta[1]?.model || 'Canon EOS';
        } else {
            activeCamera = null;
        }

        if (activeCamera) canonUsingDccFallback = false;
        return activeCamera !== null;
    } catch (err) {
        lastCanonDiagMsg = err.message;
        console.error("❌ Exception saat menghubungkan kamera:", err.message);
        return false;
    }
}

global.liveViewFrames = [];
const MAX_LIVE_FRAMES = 50;

function startLiveView() {
    if (lvInterval || !activeCamera) return;

    const evfModeOn = Buffer.alloc(4); evfModeOn.writeUInt32LE(1, 0);
  const devicePcAndLcd = Buffer.alloc(4); devicePcAndLcd.writeUInt32LE(3, 0);
  const devicePcOnly = Buffer.alloc(4); devicePcOnly.writeUInt32LE(2, 0);

  const aktifkanOutputEvf = (sisaCoba = 4) => {
      if (!activeCamera) return;
      EdsSetPropertyData(activeCamera, 0x00000501, 0, 4, evfModeOn);
      let err = EdsSetPropertyData(activeCamera, 0x00000500, 0, 4, devicePcAndLcd);
      if (err !== 0) {
          err = EdsSetPropertyData(activeCamera, 0x00000500, 0, 4, devicePcOnly);
      }
      if (err !== 0 && sisaCoba > 0) {
          setTimeout(() => aktifkanOutputEvf(sisaCoba - 1), 150);
      }
  };
    aktifkanOutputEvf();

    lvInterval = setInterval(() => {
        if (!activeCamera) return;
        let stream = [null], evfImage = [null];
        if (EdsCreateMemoryStream(0, stream) !== 0 || !stream[0]) return;
        if (EdsCreateEvfImageRef(stream[0], evfImage) !== 0 || !evfImage[0]) {
            EdsRelease(stream[0]);
            return;
        }

        const dlErr = EdsDownloadEvfImage(activeCamera, evfImage[0]);
if (dlErr === 0) {
    lvConsecutiveFatalErr = 0;
    let ptr = [null], length = [0];
    EdsGetPointer(stream[0], ptr);
    EdsGetLength(stream[0], length);
    if (length[0] > 0 && ptr[0]) {
        latestLvBuffer = Buffer.from(koffi.decode(ptr[0], 'uint8', length[0]));
        if (!global.liveViewFrames) global.liveViewFrames = [];
        global.liveViewFrames.push(latestLvBuffer);
        if (global.liveViewFrames.length > MAX_LIVE_FRAMES) {
            global.liveViewFrames.shift();
        }
    }
} else if (dlErr === 0x00000007 || dlErr === 0x00000061 || dlErr === 0x00002003 || dlErr === 0x00000080) {
    lvConsecutiveFatalErr++;
    if (lvConsecutiveFatalErr >= 3) {
        EdsRelease(evfImage[0]);
        EdsRelease(stream[0]);
        lvConsecutiveFatalErr = 0;
        tanganiKameraPutus(`Live View terputus (0x${dlErr.toString(16)})`);
        return;
    }
}
        EdsRelease(evfImage[0]);
        EdsRelease(stream[0]);
    }, 45);
}

function stopLiveView() {
    if (lvInterval) { clearInterval(lvInterval); lvInterval = null; }
    if (activeCamera) {
        // Cukup hentikan stream OutputDevice (0x0500 = 0), JANGAN matikan Evf_Mode agar tidak freeze saat lanjut foto
        const deviceNone = Buffer.alloc(4); deviceNone.writeUInt32LE(0, 0);
        EdsSetPropertyData(activeCamera, 0x00000500, 0, 4, deviceNone);
    }
}

// =======================================================
// 4. 🖥️ PEMBUATAN WINDOW APLIKASI (ELECTRON)
// =======================================================
function createWindow () {
  let startUrl = 'http://localhost:3000/event-manager.html';
  let isAutoKiosk = false;

  try {
      const cfg = safeReadJson(settingsPath, {});
      const autoOn = cfg.global?.autoLaunchEnabled === true;
      const autoEventId = (cfg.global?.autoLaunchEventId || '').trim();

      if (autoOn && autoEventId) {
          const evData = safeReadJson(eventsPath, { events: [] });
          const foundEvent = (evData.events || []).find(e => e.id === autoEventId);
          if (foundEvent) {
              activeEvent = foundEvent;
              startUrl = 'http://localhost:3000/idle.html';
              isAutoKiosk = true;
              console.log(`🚀 [AUTO-LAUNCH] Langsung masuk ke Idle Screen: "${foundEvent.judul}" (Fullscreen)`);
          } else {
              console.warn(`⚠️ [AUTO-LAUNCH] Event "${autoEventId}" tidak ditemukan, membuka Event Manager.`);
          }
      }
  } catch (e) {
      console.warn('⚠️ [AUTO-LAUNCH] Gagal membaca setelan:', e.message);
  }

  const win = new BrowserWindow({
    width: 1280,
    height: 720,
    fullscreen: isAutoKiosk,
    title: "Lacasaphoto Booth",
    frame: false,
    show: false,
    backgroundColor: '#ffffff',
    webPreferences: {
        nodeIntegration: true,
        contextIsolation: false
    }
  });

  win.setMenuBarVisibility(false);
  win.loadURL(startUrl);
  hubungkanKamera();

  win.once('ready-to-show', () => {
      if (isAutoKiosk) {
          win.setFullScreen(true);
      }
      win.show();
  });
}
// --- TAMBAHKAN DUA BARIS INI (Matikan unduh otomatis) ---
autoUpdater.autoDownload = false; 
autoUpdater.autoInstallOnAppQuit = true;

electronApp.whenReady().then(() => {
    
    // ✨ [PERBAIKAN] Trik Anti-Blokir Google Dinamis
    // Ambil User-Agent bawaan asli dari sistem PC Client
    let originalUserAgent = session.defaultSession.getUserAgent();
    
    // Hapus jejak kata "Electron" dan nama aplikasi agar 100% tersamar sebagai Chrome biasa
    let safeUserAgent = originalUserAgent.replace(/Electron\/[\d.]+\s/g, '').replace(/lacasabooth\/[\d.]+\s/gi, '');
    
    // Terapkan ke seluruh aplikasi dan sesi pop-up
    electronApp.userAgentFallback = safeUserAgent;
    session.defaultSession.setUserAgent(safeUserAgent);

    // --- BYPASS IZIN WEBCAM ELECTRON (TETAP DIPERTAHANKAN) ---
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
        if (permission === 'media') {
            callback(true); // Otomatis izinkan akses Kamera
        } else {
            callback(false); // Tolak izin lain
        }
    });

    session.defaultSession.setPermissionCheckHandler((webContents, permission) => {
        if (permission === 'media') return true;
        return false;
    });
    // ------------------------------------

    createWindow(); // Baru buat window setelah izin di-bypass

    if (electronApp.isPackaged) {
        setTimeout(() => {
            console.log("🔍 Mengecek pembaruan aplikasi utama dari GitHub Releases...");
            autoUpdater.checkForUpdates(); 
        }, 5000); 
    }
});
// =======================================================
// EVENT LISTENER AUTO-UPDATER & SINGLE INSTANCE LOCK
// =======================================================

// 1. Mencegah aplikasi dibuka 2 kali secara bersamaan (Mencegah Port 3000 Error)
electronApp.on('second-instance', () => {
    const windows = BrowserWindow.getAllWindows();
    if (windows.length) {
        if (windows[0].isMinimized()) windows[0].restore();
        windows[0].focus();
    }
});

// 2. Tangkap error jika gagal mengunduh (Ini yang menyebabkan stuck 0% sebelumnya)
autoUpdater.on('error', (err) => {
    console.error("❌ Auto-updater error:", err);
    BrowserWindow.getAllWindows().forEach(win => {
        win.webContents.send('update-error', err.message || "Gagal mengunduh pembaruan. Pastikan internet stabil.");
    });
});

// 3. Deteksi jika ada update
autoUpdater.on('update-available', (info) => {
    console.log(`🔄 Update versi ${info.version} ditemukan! Mengirim sinyal ke UI...`);
    BrowserWindow.getAllWindows().forEach(win => {
        win.webContents.send('update-available-alert', info.version);
    });
});

// 4. Menerima perintah dari UI untuk mengunduh
ipcMain.on('start-download-update', () => {
    console.log("Mulai mengunduh update...");
    // Gunakan catch untuk menangkap kegagalan awal
    autoUpdater.downloadUpdate().catch(err => console.error("Gagal memulai unduhan:", err));
});

// 5. Mengirim progress bar ke UI
autoUpdater.on('download-progress', (progressObj) => {
    let percent = progressObj.percent;
    console.log(`Progress Update: ${percent.toFixed(2)}%`);
    BrowserWindow.getAllWindows().forEach(win => {
        win.webContents.send('update-progress', percent);
    });
});

// 6. Otomatis bersihkan semua pengunci file sebelum memasang pembaruan (Mencegah app.asar corrupt!)
autoUpdater.on('update-downloaded', () => {
    console.log('✅ Update selesai diunduh. Membersihkan proses sebelum memasang pembaruan...');
    BrowserWindow.getAllWindows().forEach(win => {
        win.webContents.send('update-ready');
    });

    setTimeout(async () => {
        try { stopLiveView(); } catch (e) {}
        try { if (isEdsdkInitialized) EdsTerminateSDK(); } catch (e) {}
       matikanBotWaSafely();
        try { if (cfTunnelProcess) cfTunnelProcess.kill(); } catch (e) {}
        exec('taskkill /f /im CameraControl.exe', () => {});
        try { server.close(); } catch (e) {}

        // Parameter (isSilent = false, isForceRunAfter = true) memastikan installer menutup proses lama 100% sebelum menimpa app.asar
        autoUpdater.quitAndInstall(false, true);
    }, 3000);
});


const matikanSistem = async () => {
    console.log("🛑 Mematikan mesin & membersihkan sesi latar belakang...");
    try { stopLiveView(); } catch (_) {}
    try { if (isEdsdkInitialized) EdsTerminateSDK(); } catch (_) {}
    matikanBotWaSafely();
    if (cfTunnelProcess) cfTunnelProcess.kill();
    exec('taskkill /f /im cloudflared.exe', () => {});
    exec('taskkill /f /im CameraControl.exe', () => {});
    electronApp.quit();
};

ipcMain.on('tutup-aplikasi', matikanSistem);
ipcMain.on('app-quit', matikanSistem);
ipcMain.handle('toggle-fullscreen', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return false;
    const nextState = !win.isFullScreen();
    win.setFullScreen(nextState);
    return nextState;
});

ipcMain.handle('get-fullscreen-state', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win ? win.isFullScreen() : false;
});
// Tangani tombol 'X' bawaan Windows agar tetap melewati proses ini
electronApp.on('window-all-closed', () => { 
    if (process.platform !== 'darwin') matikanSistem();
});
// Menerima perintah cek update manual dari tombol Dashboard
ipcMain.on('cek-update-manual', () => {
    console.log("Mengecek pembaruan manual dari Dashboard...");
    autoUpdater.checkForUpdates();
});
// =======================================================
// [BARU] FITUR SINKRONISASI TEMPLATE DARI GITHUB (FIXED ASYNC)
// =======================================================
ipcMain.handle('sync-templates', async (event, githubBaseUrl) => {
    return new Promise((resolve, reject) => {
        const dbPathSync = path.join(userDataPath, 'database_frame.json');
        const frameDirSync = path.join(userDataPath, 'frames');
        if (!fs.existsSync(frameDirSync)) fs.mkdirSync(frameDirSync, { recursive: true });

        // 1. Unduh file database_frame.json dari GitHub
        const dbUrl = `${githubBaseUrl}/database_frame.json`;

        https.get(dbUrl, (res) => {
            if (res.statusCode !== 200) return reject({ error: `Gagal membaca GitHub (Error ${res.statusCode})` });
            
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', async () => {
                try {
                    const dbBaru = JSON.parse(data);
                    
                    // 2. Timpa file database di PC Klien
                    fs.writeFileSync(dbPathSync, JSON.stringify(dbBaru, null, 4));

                    // 3. Cari daftar nama gambar yang perlu diunduh
                    let filesToDownload = [];
                    for (let format in dbBaru) {
                        dbBaru[format].forEach(template => {
                            filesToDownload.push(`${template.id}.png`); 
                            if (template.img) {
                                const thumbName = template.img.replace('/frames/', '');
                                filesToDownload.push(thumbName); 
                            }
                        });
                    }

                    // 4. Proses Unduh Gambar Paralel dan TUNGGU sampai semuanya selesai
                    const downloadPromises = filesToDownload.map(fileName => {
                        return new Promise((resolveDl) => {
                            const fileUrl = `${githubBaseUrl}/frames/${fileName}`;
                            const filePath = path.join(frameDirSync, fileName);
                            
                            const fileStream = fs.createWriteStream(filePath);
                            https.get(fileUrl, (imgRes) => {
                                if(imgRes.statusCode === 200) {
                                    imgRes.pipe(fileStream);
                                    fileStream.on('finish', () => {
                                        fileStream.close();
                                        resolveDl(); // Selesai 1 gambar
                                    });
                                } else {
                                    resolveDl(); // Lanjut jika gambar 404 agar tidak error total
                                }
                            }).on('error', () => resolveDl());
                        });
                    });

                    // Tunggu semua gambar beres didownload
                    await Promise.all(downloadPromises);
                    resolve({ success: true, message: "Sinkronisasi berhasil! Refresh halaman ini." });

                } catch (err) {
                    reject({ error: "Format JSON di GitHub salah." });
                }
            });
        }).on('error', (err) => reject({ error: err.message }));
    });
});

// =======================================================
// 5. 🗄️ ENDPOINT DATABASE (EVENT MANAGER & SESSION)
// =======================================================
expressApp.get('/api/events', (req, res) => {
    try {
        const data = JSON.parse(fs.readFileSync(eventsPath, 'utf8'));
        res.json({ success: true, events: data.events });
    } catch (e) { res.json({ success: false, events: [] }); }
});

expressApp.post('/api/events', (req, res) => {
    try {
        const { judul, deskripsi, mode, payment } = req.body;
        const data = JSON.parse(fs.readFileSync(eventsPath, 'utf8'));
        const newEvent = {
            id: 'EVT-' + Date.now(),
            judul: judul || 'Untitled Event',
            deskripsi: deskripsi || '',
            mode: mode, 
            payment: payment, 
            tanggal: new Date().toISOString()
        };
        data.events.push(newEvent);
        fs.writeFileSync(eventsPath, JSON.stringify(data, null, 2));
        res.json({ success: true, event: newEvent });
    } catch (e) { res.status(500).json({ success: false, message: 'Gagal menyimpan event' }); }
});

expressApp.delete('/api/events/:id', (req, res) => {
    try {
        let data = JSON.parse(fs.readFileSync(eventsPath, 'utf8'));
        data.events = data.events.filter(e => e.id !== req.params.id);
        fs.writeFileSync(eventsPath, JSON.stringify(data, null, 2));

        // Jika event yang dihapus sedang disetel sebagai Auto-Launch, matikan otomatis
        const cfg = safeReadJson(settingsPath, {});
        if (cfg.global && cfg.global.autoLaunchEventId === req.params.id) {
            cfg.global.autoLaunchEnabled = false;
            cfg.global.autoLaunchEventId = '';
            atomicWriteJson(settingsPath, cfg);
        }

        res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false }); }
});

expressApp.post('/api/launch-event', (req, res) => {
    activeEvent = req.body.event; 
    res.json({ success: true, url: '/idle.html' }); 
});

expressApp.get('/api/current-event', (req, res) => {
    if (activeEvent) {
        res.json({ success: true, event: activeEvent });
    } else {
        res.json({ success: false, message: "Tidak ada event aktif" });
    }
});

let currentTransaction = { status: 'pending', method: null };

expressApp.post('/api/create-payment', (req, res) => {
    const { method } = req.body;
    currentTransaction = {
        id: 'TRX-' + Date.now(),
        method: method, 
        status: method === 'cash' ? 'paid' : 'pending',
        amount: 50000
    };
    res.json({ success: true, transaction: currentTransaction });
});

expressApp.get('/api/check-payment-status', (req, res) => {
    res.json({ success: true, status: currentTransaction.status });
});

expressApp.post('/api/confirm-cash-payment', (req, res) => {
    currentTransaction.status = 'paid';
    const cfgCash = safeReadJson(settingsPath, {});
    const cashAmt = parseInt(req.body?.amount) || parseInt(cfgCash.global?.qrisPriceStatic) || parseInt(qrisSettings.dynamicPrice) || 35000;
    catatTransaksiAnalitik({
        id: currentTransaction.id || `CASH-${Date.now()}`,
        type: 'session',
        paymentMethod: 'cash',
        amount: cashAmt,
        mode: activeEvent?.mode || 'photobooth',
        eventName: activeEvent?.judul || 'Tanpa Event'
    });
    res.json({ success: true, message: "Pembayaran tunai dikonfirmasi." });
});

expressApp.post('/api/start-session', (req, res) => {
    const { sessionId } = req.body;
    if (sessionId) {
        global.liveFramesByPhoto = {};
        global.lastCapturedLiveFrames = null;
        activeSessionId = sessionId;
        const sessionDir = path.join(uploadDir, activeSessionId);
        
        if (!fs.existsSync(sessionDir)) {
            fs.mkdirSync(sessionDir, { recursive: true });
        }
        console.log(`\n🎉 SESI BARU DIMULAI: ${activeSessionId}`);
    }
    res.json({ success: true, sessionId: activeSessionId });
});


// =======================================================
// 6. 🎛️ DASHBOARD API: SETTINGS & TEMPLATES
// =======================================================
const storageIdle = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, customAssetsDir); // [DIUBAH] Simpan di folder AppData / custom_assets
    },
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname);
        cb(null, `custom-idle-${Date.now()}${ext}`);
    }
});

const uploadIdle = multer({ 
    storage: storageIdle,
    limits: { fileSize: 25 * 1024 * 1024 } 
});

expressApp.post('/api/upload-idle', uploadIdle.single('idleFile'), (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "Tidak ada file yang diterima." });
        }

        const fileUrl = `/assets/${req.file.filename}`;
        
        let settings = {};
        if (fs.existsSync(settingsPath)) {
            settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        }
        if (!settings.global) settings.global = {};

        // [DIUBAH] Hapus file custom lama (jika ada) di customAssetsDir
        if (settings.global.customIdleScreen) {
            const oldFileName = path.basename(settings.global.customIdleScreen);
            const oldFilePath = path.join(customAssetsDir, oldFileName);
            if (fs.existsSync(oldFilePath)) fs.unlinkSync(oldFilePath);
        }

        settings.global.customIdleScreen = fileUrl;
        fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

        res.json({ success: true, message: "Layar Utama berhasil diperbarui!", fileUrl: fileUrl });
    } catch (error) {
        console.error("Error upload idle screen:", error);
        res.status(500).json({ success: false, message: error.message });
    }
});
const storageFrame = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, frameDir); 
    },
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname);
        const isThumb = file.fieldname === 'fileThumb';
        const fileName = isThumb ? `thumb_${req.body.idFrame}${ext}` : `${req.body.idFrame}.png`;
        cb(null, fileName);
    }
});
const uploadFrame = multer({ storage: storageFrame });

expressApp.post('/api/upload-frame', uploadFrame.fields([
    { name: 'fileFrame', maxCount: 1 },
    { name: 'fileThumb', maxCount: 1 }
]), (req, res) => {
    try {
        const { formatFoto, namaFrame, idFrame, layoutData } = req.body;
        const parsedLayout = JSON.parse(layoutData);
        const files = req.files;

        if (!files['fileFrame'] || !files['fileThumb']) {
            return res.status(400).json({ success: false, message: "File frame atau thumbnail tidak ditemukan." });
        }

       const dbPath = path.join(userDataPath, 'database_frame.json');
        let dbData = {};

        if (fs.existsSync(dbPath)) {
            dbData = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
        }

        if (!dbData[formatFoto]) {
            dbData[formatFoto] = [];
        }

        dbData[formatFoto] = dbData[formatFoto].filter(t => t.id !== idFrame);

        const newTemplate = {
            id: idFrame,
            nama: namaFrame,
            img: `/frames/${files['fileThumb'][0].filename}`,
            isHidden: false,
            layout: parsedLayout
        };

        dbData[formatFoto].push(newTemplate);
        fs.writeFileSync(dbPath, JSON.stringify(dbData, null, 4));

        res.json({ success: true, message: "Template berhasil disimpan!" });
    } catch (error) {
        console.error("Error upload frame:", error);
        res.status(500).json({ success: false, message: error.message });
    }
});

expressApp.post('/api/upload-video', upload.single('poseVideo'), (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, message: 'Tidak ada file video' });
        const videoPath = path.join(customAssetsDir, 'pose.mp4');

        // [PERBAIKAN] Hapus video lama dulu, lalu copy
        if (fs.existsSync(videoPath)) {
            try { fs.unlinkSync(videoPath); } catch(e) {}
        }
        fs.copyFileSync(req.file.path, videoPath);
        fs.unlinkSync(req.file.path);

        res.json({ success: true, message: 'Video pose berhasil diperbarui!' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

expressApp.get('/api/open-uploads-folder', (req, res) => {
    try {
        const command = `explorer "${uploadDir}"`;
        exec(command, (err) => {
            if (err) {
                console.error("Gagal membuka folder:", err);
                return res.json({ success: false, message: "Gagal membuka folder" });
            }
            res.json({ success: true });
        });
    } catch (e) {
        res.status(500).json({ success: false });
    }
});
expressApp.get('/api/open-hot-folder', (req, res) => {
    try {
        if (!fs.existsSync(watchFolder)) fs.mkdirSync(watchFolder, { recursive: true });
        exec(`explorer "${watchFolder}"`);
        res.json({ success: true, path: watchFolder });
    } catch (e) {
        res.status(500).json({ success: false });
    }
});

expressApp.get('/liveview.jpg', (req, res) => {
    if (!latestLvBuffer) return res.status(404).send('Frame belum siap');
    res.set('Content-Type', 'image/jpeg');
    res.send(latestLvBuffer);
});

expressApp.get('/api/settings', (req, res) => {
    const data = safeReadJson(settingsPath, {});
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json(data);
});

expressApp.post('/api/settings', (req, res) => {
    try {
        let currentSettings = safeReadJson(settingsPath, {});
        const newSettings = { ...currentSettings, ...req.body };
        
        if (req.body.global) {
            newSettings.global = { ...(currentSettings.global || {}), ...req.body.global };
        }

        atomicWriteJson(settingsPath, newSettings);
        const eng1 = (newSettings.global?.cameraEngine || 'canon').toLowerCase();
     const eng2 = (newSettings.global?.cameraEngine2 || '').toLowerCase();
    const pakaiDcc = (eng1 === 'sony' || eng1 === 'nikon') || (newSettings.global?.dualCameraEnabled && (eng2 === 'sony' || eng2 === 'nikon')) || canonUsingDccFallback;
     if (!pakaiDcc) {
         matikanDccDaemon();
     } else {
         pastikanDccDaemonAktif();
     }
     cekKetidaksesuaianKamera();
        res.json({ success: true, message: "Pengaturan berhasil disimpan dengan aman!" });
    } catch (err) { 
        console.error("Gagal simpan setting:", err);
        res.json({ success: false, message: "Gagal menyimpan pengaturan." }); 
    }
});
// =======================================================
// [BARU] API FACTORY RESET (DANGER ZONE)
// =======================================================
expressApp.post('/api/factory-reset', (req, res) => {
    try {
        console.log("🧨 Memulai proses Reset Sistem ke Default...");

        // 1. Hapus Gambar QRIS Toko [DIUBAH KE customAssetsDir]
        const qrisPath = path.join(customAssetsDir, 'qris_static.png');
        if (fs.existsSync(qrisPath)) fs.unlinkSync(qrisPath);

        // 2. Hapus Video Panduan Pose [DIUBAH KE customAssetsDir]
        const posePath = path.join(customAssetsDir, 'pose.mp4');
        if (fs.existsSync(posePath)) fs.unlinkSync(posePath);

        // 3. Hapus Custom Idle Screen (Tampilan Layar Utama Custom) [DIUBAH KE customAssetsDir]
        if (fs.existsSync(customAssetsDir)) {
            const assetsFiles = fs.readdirSync(customAssetsDir);
            assetsFiles.forEach(file => {
                if (file.startsWith('custom-idle-')) {
                    fs.unlinkSync(path.join(customAssetsDir, file));
                }
            });
        }

        // 4. Timpa settings.json kembali ke setelan Pabrik (Default)
        const defaultSettings = {
            photobox: { sessionTimer: 300 },
            collage: { timer: 5, sessionTimer: 300, maxRetake: 3 },
            newspaper: { sessionTimer: 300, maxRetake: 0 },
            global: {
                theme: "theme-pop-art",
                customIdleScreen: null,
                extraPrintPrice: 15000,
                cameraEngine: "canon",
                cameraPort: "",
                liveViewBrightness: 100,
                flashWorkaround: false,
                mirrorCamera: true,
                livePhotoEnabled: false,
                cloudStorage: true,
                driveParentFolderId: "",
                printer4R: "",
                printerA4: "",
                cloudflareToken: "" // <-- Token CF di pengaturan umum dikosongkan
            },
            waMessage: "Halo dari Lacasaphoto! 📸\n\nTerima kasih sudah berfoto ria bersama kami. Berikut link foto kamu:\n\n🔗 {link}"
        };
        fs.writeFileSync(settingsPath, JSON.stringify(defaultSettings, null, 2));

        // 4.5. [BARU] Kosongkan Token Cloudflare & Server/Client Key Midtrans QRIS
        const qrisDataPath = path.join(userDataPath, 'qris_data.json');
        const defaultQris = {
            type: 'static', 
            gateway: 'midtrans',
            staticImageUrl: '/assets/qris_static.png',
            dynamicPrice: 35000,
            dynamicExtraPrice: 15000,
            key1: '',
            key2: '',
            key3: '',
            cloudflareToken: ''
        };
        qrisSettings = { ...defaultQris }; // Reset juga variabel yang ada di RAM!
        fs.writeFileSync(qrisDataPath, JSON.stringify(defaultQris, null, 2));
        // Hentikan Cloudflare Tunnel yang berjalan karena tokennya sudah dihapus
        if (cfTunnelProcess) {
            cfTunnelProcess.removeAllListeners('close');
            cfTunnelProcess.kill();
        }
        exec('taskkill /f /im cloudflared.exe', () => {});

        // 5. Bersihkan Daftar Event yang sedang berjalan
        fs.writeFileSync(eventsPath, JSON.stringify({ events: [] }, null, 2));
        activeEvent = null; // Matikan event aktif di memori
        activeSessionId = 'DEFAULT_SESSION';

        // 6. Reset Laporan Analitik (MENGOSONGKAN FOLDER UPLOADS)
        // [PERBAIKAN BUG EPERM] Kita hapus isinya satu per satu, BUKAN merename foldernya
        if (fs.existsSync(uploadDir)) {
            const files = fs.readdirSync(uploadDir);
            for (const file of files) {
                const filePath = path.join(uploadDir, file);
                try {
                    // rmSync akan menghapus file, beserta folder dan sub-foldernya secara paksa
                    fs.rmSync(filePath, { recursive: true, force: true });
                } catch (err) {
                    console.error(`Gagal menghapus file/folder ${file}:`, err.message);
                }
            }
            console.log(`[SISTEM] Analitik direset. Folder uploads telah dikosongkan.`);
        }

        // Catatan: Kredensial GDrive (token.json & oauth_credentials.json) TIDAK disentuh/dihapus.
        saveAnalyticsLedger([]);
        console.log("✅ Factory Reset Selesai!");
        res.json({ success: true, message: "Sistem berhasil direset ke Default." });

    } catch (error) {
        console.error("❌ Error Factory Reset:", error);
        res.status(500).json({ success: false, message: error.message });
    }
});


// =======================================================
// GOOGLE DRIVE API ROUTES
// =======================================================
expressApp.post('/api/upload-drive-credentials', upload.single('credentialsFile'), (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, message: 'Tidak ada file JSON yang diunggah' });
        
        fs.renameSync(req.file.path, CREDENTIALS_PATH);
        
        if (fs.existsSync(TOKEN_PATH)) fs.unlinkSync(TOKEN_PATH);

        // Update oauth2Client secara otomatis tanpa perlu restart server
        initGoogleAuth();

        res.json({ success: true, message: 'File kredensial berhasil disimpan! Silakan Login ke Google.' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

expressApp.get('/api/check-drive-status', (req, res) => {
    const hasOauth = fs.existsSync(CREDENTIALS_PATH);
    const hasToken = fs.existsSync(TOKEN_PATH);
    res.json({ hasOauth, hasToken });
});

expressApp.post('/api/disconnect-drive', (req, res) => {
    try {
        if (fs.existsSync(TOKEN_PATH)) {
            fs.unlinkSync(TOKEN_PATH);
            console.log("🟢 Token G-Drive berhasil dihapus oleh pengguna.");
        } else {
            console.log("🟡 File token tidak ditemukan, mungkin sudah terhapus.");
        }
        return res.status(200).json({ success: true, message: 'Koneksi akun berhasil diputuskan.' });
    } catch (e) {
        console.error("🔴 Error saat memutuskan koneksi G-Drive:", e);
        return res.status(500).json({ success: false, message: 'Gagal menghapus token di server.' });
    }
});
expressApp.post('/api/drive/create-folder', async (req, res) => {
    try {
        if (typeof createDriveFolder !== 'function') {
            return res.status(500).json({ success: false, message: "Modul Google Drive belum siap." });
        }
        const { folderName, mode } = req.body;
        const namaFinal = (folderName || '').trim() || (mode === 'single_mixed' ? 'Lacasabooth_Campur' : 'Lacasabooth_Hasil_Foto');
        const result = await createDriveFolder(namaFinal);

        // Langsung simpan ID folder ke settings.json
        const dbSet = safeReadJson(settingsPath, {});
        if (!dbSet.global) dbSet.global = {};
        if (mode === 'single_mixed') {
            dbSet.global.driveMixedFolderId = result.id;
        } else {
            dbSet.global.driveParentFolderId = result.id;
        }
        atomicWriteJson(settingsPath, dbSet);

        res.json({ success: true, folderId: result.id, folderName: result.name, link: result.link });
    } catch (err) {
        console.error("❌ [DRIVE CREATE FOLDER]:", err.message);
        res.status(500).json({ success: false, message: err.message });
    }
});

// Variabel penampung token KEDUANYA (ID dan Access)
let tempSaaSTokens = null; 

expressApp.get('/api/auth-google', (req, res) => {
    try {
        if (!oauth2Client) return res.status(400).json({ success: false, message: 'File oauth_credentials.json belum dikonfigurasi.' });

        tempSaaSTokens = null; // Reset token setiap kali mulai login

        const authUrl = oauth2Client.generateAuthUrl({
            access_type: 'offline',
            scope: ['openid', 'profile', 'email', 'https://www.googleapis.com/auth/drive.file'],
            prompt: 'consent select_account' 
        });
        
        require('electron').shell.openExternal(authUrl);
        res.json({ success: true, message: "Browser utama telah dibuka." });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

expressApp.get('/api/auth-google-callback', async (req, res) => {
    const code = req.query.code;
    
    if (!oauth2Client || !code) return res.status(400).send("Gagal: Kredensial tidak valid.");
    
    try {
        const { tokens } = await oauth2Client.getToken(code);
        oauth2Client.setCredentials(tokens);
        
        fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens));
        // Jika PC klien baru belum memiliki ID Folder G-Drive, buatkan otomatis agar langsung siap pakai!
try {
    const dbSet = safeReadJson(settingsPath, {});
    if (!dbSet.global) dbSet.global = {};
    if (!dbSet.global.driveParentFolderId && typeof createDriveFolder === 'function') {
        const autoFolder = await createDriveFolder('Lacasabooth_Hasil_Foto');
        dbSet.global.driveParentFolderId = autoFolder.id;
        atomicWriteJson(settingsPath, dbSet);
        console.log(`📁 [G-DRIVE] Folder otomatis dibuat: ${autoFolder.name} (${autoFolder.id})`);
    }
} catch (autoErr) {
    console.warn("⚠️ Gagal membuat folder otomatis saat login:", autoErr.message);
}
        console.log("🟢 Token G-Drive berhasil disimpan!");
        
        // Simpan KEDUA token agar bisa dipakai Firebase tanpa error
        tempSaaSTokens = {
            idToken: tokens.id_token,
            accessToken: tokens.access_token
        };
        
        res.send(`
            <div style="font-family: sans-serif; text-align: center; margin-top: 50px;">
                <h2 style="color: #10b981;">✅ Sukses Terhubung!</h2>
                <p>Akun Google Anda berhasil disambungkan.</p>
                <p>Silakan tutup tab browser ini dan kembali ke aplikasi Lacasabooth.</p>
            </div>
            <script>setTimeout(() => window.close(), 3000);</script>
        `);
    } catch (error) {
        console.error("🔴 Error saat menyimpan token:", error);
        res.status(500).send("Gagal menyimpan token.");
    }
});

expressApp.get('/api/check-saas-token', (req, res) => {
    if (tempSaaSTokens) {
        res.json({ success: true, tokens: tempSaaSTokens });
        tempSaaSTokens = null; // Segera hapus demi keamanan
    } else {
        res.json({ success: false });
    }
});


// =======================================================
// TEMPLATE & QRIS
// =======================================================
expressApp.get('/api/frames', (req, res) => {
    if (fs.existsSync(dbPath)) {
        let db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
        
        // [PERBAIKAN] Otomatis tambahkan array kosong jika format baru (seperti "8" atau "news") belum ada di file database lama
        const formatStandar = ["1", "2", "3", "4", "6", "8", "news-1", "news-2", "news-3", "news-4"];
        formatStandar.forEach(fmt => {
            if (!db[fmt]) db[fmt] = [];
        });

        if (req.query.all !== 'true') {
            for (let format in db) {
                if (db[format]) db[format] = db[format].filter(t => t.isHidden !== true);
            }
        }
        res.json(db);
    } else {
        res.json({ "1": [], "2": [], "4": [], "6": [], "8": [], "news-1": [], "news-2": [], "news-3": [], "news-4": [] });
    }
});

expressApp.post('/api/delete-template', (req, res) => {
    try {
        const { format, idTemplate } = req.body;
    
        let db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
        if (db[format]) {
            db[format] = db[format].filter(t => t.id !== idTemplate);
            fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));
        }
        res.json({ success: true, message: "Template berhasil dihapus!" });
    } catch (error) { res.status(500).json({ success: false }); }
});

expressApp.post('/api/toggle-template', (req, res) => {
    try {
        const { format, idTemplate, isHidden } = req.body;
        
        let db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
        
        if (db[format]) {
            const templateIndex = db[format].findIndex(t => t.id === idTemplate);
            if (templateIndex !== -1) {
                db[format][templateIndex].isHidden = isHidden;
                fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));
                return res.json({ success: true, message: "Status template diperbarui!" });
            }
        }
        res.status(404).json({ success: false, message: "Template tidak ditemukan" });
    } catch (error) { res.status(500).json({ success: false }); }
});

expressApp.post('/api/edit-template', (req, res) => {
    try {
        const { format, idTemplate, nama, coords, qrSlot } = req.body;
        let db = safeReadJson(dbPath, {});

        if (db[format]) {
            const templateIndex = db[format].findIndex(t => t.id === idTemplate);
            if (templateIndex !== -1) {
                if (nama !== undefined) db[format][templateIndex].nama = nama;
                if (coords !== undefined) db[format][templateIndex].layout.coords = coords;
                if (qrSlot !== undefined) db[format][templateIndex].layout.qrSlot = qrSlot;

                atomicWriteJson(dbPath, db);
                return res.json({ success: true, message: "Template berhasil diperbarui!" });
            }
        }
        res.status(404).json({ success: false, message: "Template tidak ditemukan" });
    } catch (error) { res.status(500).json({ success: false }); }
});

expressApp.post('/api/upload-qris', upload.single('qrisImage'), (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, message: 'Tidak ada file gambar' });
        
        const qrisPath = path.join(customAssetsDir, 'qris_static.png');
        
        // [PERBAIKAN] Hapus file QRIS yang lama terlebih dahulu jika ada
        if (fs.existsSync(qrisPath)) {
            try { fs.unlinkSync(qrisPath); } catch(e) { console.log("Gagal hapus file lama (mungkin sedang dibaca)"); }
        }
        
        // [PERBAIKAN] Gunakan metode salin lalu hapus (Lebih aman dari bentrok/kunci file di Windows)
        fs.copyFileSync(req.file.path, qrisPath);
        fs.unlinkSync(req.file.path);
        
        res.json({ success: true, message: 'QRIS berhasil diperbarui!' });
    } catch (err) {
        console.error("Gagal Upload QRIS:", err);
        res.status(500).json({ success: false, message: err.message });
    }
});

expressApp.get('/api/get-qris', (req, res) => {
    // [DIUBAH] Cek dari customAssetsDir dulu, lalu ke assetsDir bawaan
    const qrisCustomPath = path.join(customAssetsDir, 'qris_static.png');
    const qrisDefaultPath = path.join(assetsDir, 'qris_static.png');

    if (fs.existsSync(qrisCustomPath) || fs.existsSync(qrisDefaultPath)) {
        res.json({ success: true, url: `/assets/qris_static.png?t=${Date.now()}` });
    } else {
        res.json({ success: false, message: "QRIS belum diatur" });
    }
});

// =======================================================
// [FIXED 100%] API KONTROL SEGITIGA EXPOSURE CANON EDSDK
// =======================================================
const kEdsPropID_ISOSpeed = 0x00000402; // ISO Speed Resmi Canon
const kEdsPropID_Av       = 0x00000405; // Aperture (Av) Resmi Canon
const kEdsPropID_Tv       = 0x00000406; // ✅ Shutter Speed (Tv) Resmi Canon adalah 0x00000406!

expressApp.post('/api/camera-exposure', async (req, res) => {
    if (!activeCamera) return res.json({ success: false, message: "Kamera belum terhubung via USB" });
    const { iso, tv, av } = req.body;
    let debugLog = [];

    try {
        const setPropAsync = async (propId, valHex, name) => {
            if (valHex === undefined || valHex === null || valHex === "") return;
            // Untuk Tv dan Av, abaikan jika dropdown masih tertulis "auto"
            if (valHex === "auto" && propId !== kEdsPropID_ISOSpeed) return;

            let parsedVal = (valHex === "auto") ? 0x00 : parseInt(valHex, 16);
            if (isNaN(parsedVal)) return;

            let buf = Buffer.alloc(4);
            buf.writeUInt32LE(parsedVal, 0);
            let err = EdsSetPropertyData(activeCamera, propId, 0, 4, buf);
            if (err !== 0) {
                debugLog.push(`${name} Err:0x${err.toString(16)}`);
            }
            // Beri jeda 60ms agar prosesor kamera Canon selesai memproses 1 perintah sebelum perintah berikutnya masuk
            await new Promise(r => setTimeout(r, 60));
        };

        await setPropAsync(kEdsPropID_ISOSpeed, iso, "ISO");
        await setPropAsync(kEdsPropID_Tv, tv, "Tv");
        await setPropAsync(kEdsPropID_Av, av, "Av");

        res.json({ success: true, debug: debugLog.join(' | ') });
    } catch (err) {
        res.json({ success: false, message: "Gagal menyetel kamera: " + err.message });
    }
});

expressApp.get('/api/sync-camera', (req, res) => {
    if (!activeCamera) return res.json({ success: false, message: "Kamera belum terhubung / mati" });
    try {
        let debugLog = [];
        const getProp = (propId, name) => {
            let buf = Buffer.alloc(4);
            let err = EdsGetPropertyData(activeCamera, propId, 0, 4, buf);
            if (err === 0) {
                let val = buf.readUInt32LE(0);
                if (val === 0 || val === 0xffffffff) return "auto";
                return val.toString(16).toLowerCase();
            }
            debugLog.push(`${name} Err:0x${err.toString(16)}`);
            return "auto";
        };
        
        res.json({ 
            success: true, 
            iso: getProp(kEdsPropID_ISOSpeed, "ISO"), 
            tv: getProp(kEdsPropID_Tv, "Tv"), 
            av: getProp(kEdsPropID_Av, "Av"),
            debug: debugLog.join(' | ')
        });
    } catch (err) {
        res.json({ success: false, message: "Gagal membaca mesin dari kamera" });
    }
});
expressApp.post('/toggle-liveview', (req, res) => {
    const { state } = req.body;
    if (state) startLiveView();
    else stopLiveView();
    res.status(200).json({ success: true });
});
// =======================================================
// 🔄 API PENGALIH KAMERA REAL-TIME (KAMERA 1 <-> KAMERA 2)
// =======================================================
expressApp.post('/api/switch-camera', async (req, res) => {
    try {
        let settings = safeReadJson(settingsPath, {});
        if (!settings.global) settings.global = {};

        const isDualEnabled = settings.global.dualCameraEnabled === true;
        if (!isDualEnabled) {
            return res.json({ success: false, message: "Fitur Dual Kamera sedang NONAKTIF di Dashboard." });
        }

        const currentSlot = parseInt(settings.global.activeCameraSlot) || 1;
        const nextSlot = req.body.targetSlot ? parseInt(req.body.targetSlot) : (currentSlot === 1 ? 2 : 1);

        settings.global.activeCameraSlot = nextSlot;
        atomicWriteJson(settingsPath, settings);
        currentActiveCameraSlot = nextSlot;

        const eng1 = (settings.global.cameraEngine || 'canon').toLowerCase();
        const eng2 = (settings.global.cameraEngine2 || 'webcam').toLowerCase();
        const engineTarget = (nextSlot === 1) ? eng1 : eng2;
        const bothCanon = (eng1 === 'canon' && eng2 === 'canon');
        const wasLvRunning = (lvInterval !== null);

        if (wasLvRunning) {
            stopLiveView();
            latestLvBuffer = null;
            // Beri jeda 250ms agar EVF kamera sebelumnya tuntas berhenti sebelum kamera tujuan mulai streaming
            await new Promise(r => setTimeout(r, 250));
        }

        let switchedCameraInfo = '';

        if (engineTarget === 'canon') {
            if (bothCanon) {
                // Jika Canon #2 belum terbuka (baru dicolok belakangan), pindai tanpa memutus Canon #1
                if (nextSlot === 2 && !canonCameraRefs[1]) {
                    hubungkanKamera(false, 2);
                } else if (nextSlot === 1 && !canonCameraRefs[0]) {
                    hubungkanKamera(false, 1);
                }

                if (nextSlot === 2) {
                    if (!canonCameraRefs[1]) {
                        return res.json({
                            success: false,
                            message: "Kamera Canon ke-2 belum terdeteksi di USB! Pastikan keduanya menyala lalu klik Scan Ulang Kamera."
                        });
                    }
                    activeCamera = canonCameraRefs[1];
                    const m2 = canonCameraMeta[1];
                    switchedCameraInfo = m2 ? `${m2.model} (SN: ${m2.serial})` : 'Canon #2';
                } else {
                    activeCamera = canonCameraRefs[0] || canonCameraRefs[1];
                    const m1 = canonCameraMeta[0];
                    switchedCameraInfo = m1 ? `${m1.model} (SN: ${m1.serial})` : 'Canon #1';
                }
            } else {
                if (!canonCameraRefs[0]) hubungkanKamera(false, nextSlot);
                else activeCamera = canonCameraRefs[0];
                switchedCameraInfo = canonCameraMeta[0]?.model || 'Canon EOS';
            }

            if (wasLvRunning && activeCamera) startLiveView();
        }

        io.emit('camera-switched', {
            activeSlot: nextSlot,
            engine: engineTarget,
            cameraLabel: switchedCameraInfo,
            webcamDeviceId: (nextSlot === 1) ? (settings.global.webcamDeviceId1 || '') : (settings.global.webcamDeviceId2 || '')
        });

        console.log(`🔄 [DUAL CAMERA] Beralih ke Kamera ${nextSlot} (${engineTarget.toUpperCase()} ${switchedCameraInfo})`);
        res.json({
            success: true,
            activeSlot: nextSlot,
            engine: engineTarget,
            cameraLabel: switchedCameraInfo,
            webcamDeviceId: (nextSlot === 1) ? (settings.global.webcamDeviceId1 || '') : (settings.global.webcamDeviceId2 || '')
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});
// =======================================================
// 📷 MESIN SHUTTER FISIK SONY & NIKON (DIGICAMCONTROL DAEMON + REMOTE CLI)
// =======================================================
const dccDir = path.join(__dirname, 'sdk', 'dcc').replace('app.asar', 'app.asar.unpacked');
const dccCmdPath = path.join(dccDir, 'CameraControlCmd.exe');
const dccRemoteCmdPath = path.join(dccDir, 'CameraControlRemoteCmd.exe');
const dccGuiPath = path.join(dccDir, 'CameraControl.exe');

let isDccBusy = false;
let dccStartupPromise = null;
let dccCameraConnected = false;
let dccDetectedModel = "";

function bersihkanOutputDcc(rawStdout) {
    return (rawStdout || "")
        .replace(/^:;response:/i, "")
        .replace(/^:;message:/i, "")
        .trim();
}

function jalankanDccRemote(argStr, timeoutMs = 8000) {
    return new Promise((resolve) => {
        if (!fs.existsSync(dccRemoteCmdPath)) {
            return resolve({ ok: false, raw: "", clean: "" });
        }
        exec(`"${dccRemoteCmdPath}" ${argStr}`, { timeout: timeoutMs, cwd: dccDir }, (err, stdout, stderr) => {
            const raw = (stdout || "").trim();
            const clean = bersihkanOutputDcc(raw);
            const low = (raw + " " + (stderr || "")).toLowerCase();
            const hasPipeErr = Boolean(err) || low.includes('unable to connect') || low.includes('pipe') || low.includes('timed out');
            resolve({ ok: !hasPipeErr, raw, clean, stderr: (stderr || "").trim() });
        });
    });
}

function matikanDccDaemon() {
    dccCameraConnected = false;
    dccDetectedModel = "";
    return new Promise((resolve) => {
        exec('taskkill /f /im CameraControl.exe', () => setTimeout(resolve, 400));
    });
}

function pastikanDccDaemonAktif() {
    if (dccStartupPromise) return dccStartupPromise;

    dccStartupPromise = new Promise((resolve) => {
        if (!fs.existsSync(dccGuiPath) || !fs.existsSync(dccRemoteCmdPath)) {
            dccStartupPromise = null;
            return resolve(false);
        }

        const tungguSiap = async (percobaan = 0) => {
            if (percobaan > 15) {
                dccStartupPromise = null;
                return resolve(false);
            }
            const ping = await jalankanDccRemote('/c list cameras', 2500);
            if (ping.ok && ping.raw.length > 0 && !ping.raw.toLowerCase().includes('error')) {
                dccStartupPromise = null;
                return resolve(true);
            }
            setTimeout(() => tungguSiap(percobaan + 1), 1000);
        };

        exec('tasklist /FI "IMAGENAME eq CameraControl.exe"', (err, stdout) => {
            if (!err && stdout && stdout.toLowerCase().includes('cameracontrol.exe')) {
                return tungguSiap(0);
            }
            console.log("🚀 [DCC] Menjalankan CameraControl.exe (Minimized)...");
            const psCmd = `Start-Process -FilePath '${dccGuiPath}' -WorkingDirectory '${dccDir}' -WindowStyle Minimized`;
            exec(`powershell -NoProfile -Command "${psCmd}"`, () => {
                setTimeout(() => tungguSiap(0), 3000);
            });
        });
    });

    return dccStartupPromise;
}

// Jalankan otomatis saat startup HANYA jika engine aktif di settings.json adalah Sony atau Nikon
try {
    const initCfg = safeReadJson(settingsPath, {});
    const eng1 = (initCfg?.global?.cameraEngine || 'canon').toLowerCase();
    const eng2 = (initCfg?.global?.cameraEngine2 || '').toLowerCase();
    if (eng1 === 'sony' || eng1 === 'nikon' || (initCfg?.global?.dualCameraEnabled && (eng2 === 'sony' || eng2 === 'nikon'))) {
        pastikanDccDaemonAktif();
    }
} catch (e) {}

function jepretViaDigiCamControl(isPotret, isMirror, liveFramesBase64 = []) {
    return new Promise(async (resolve, reject) => {
        if (!fs.existsSync(dccCmdPath) && !fs.existsSync(dccRemoteCmdPath)) {
            return reject(new Error("File sdk/dcc/CameraControlCmd.exe tidak ditemukan!"));
        }
        if (isDccBusy) {
            return reject(new Error("Kamera masih memproses jepretan sebelumnya, tunggu sebentar."));
        }
        isDccBusy = true;

        const rawTempPath = path.join(tempDir, `dcc_raw_${Date.now()}.jpg`);
        const newFileName = `foto_${9999999999999 - Date.now()}_mentah.jpg`;
        const sessionDir = path.join(uploadDir, activeSessionId);
        if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

        const finalFilePath = path.join(sessionDir, newFileName);
        const finalTmpPath = finalFilePath + '.tmp';

        if (Array.isArray(liveFramesBase64) && liveFramesBase64.length > 0) {
            if (!global.liveFramesByPhoto) global.liveFramesByPhoto = {};
            global.liveFramesByPhoto[newFileName] = {
                buffer: liveFramesBase64.map(b64 => Buffer.from(b64.replace(/^data:image\/\w+;base64,/, ""), 'base64')),
                isMirrored: false,
                isWebcam: true
            };
        }

        const daemonReady = await pastikanDccDaemonAktif();
        const useRemote = daemonReady && fs.existsSync(dccRemoteCmdPath);

        // Catat file terakhir sebelum jepret (sebagai fallback jika DCC simpan ke folder Pictures)
        let prevLastCaptured = "";
        if (useRemote) {
            const beforeRes = await jalankanDccRemote('/c get lastcaptured', 2500);
            prevLastCaptured = beforeRes.clean;
        }

        const cmd = useRemote
            ? `"${dccRemoteCmdPath}" /c capture "${rawTempPath}"`
            : `"${dccCmdPath}" /filename "${rawTempPath}" /capture`;

        console.log(`📸 [DCC ${useRemote ? 'REMOTE' : 'CLI'}] Menekan shutter fisik Sony/Nikon...`);

        exec(cmd, { timeout: 20000, cwd: dccDir }, async (error, stdout, stderr) => {
            const outText = (stdout || "").trim();
            const outLower = outText.toLowerCase();

            if (error) {
                isDccBusy = false;
                console.error("❌ [DCC ERROR]:", stderr || error.message);
                return reject(new Error(stderr || error.message));
            }

            if (outLower.includes('no connected device') || outLower.includes('no camera') || outLower.includes('unable to connect')) {
                isDccBusy = false;
                dccCameraConnected = false;
                console.error("❌ [DCC] Kamera tidak terdeteksi:", outText);
                return reject(new Error("Kamera Sony/Nikon tidak terdeteksi di USB. Pastikan kabel Micro-USB Data tersambung & mode PC Remote."));
            }

            // Cari file hasil jepretan: cek rawTempPath dulu, lalu fallback cek lastcaptured dari DCC
            let sourcePhotoPath = null;
            let isFromTempPath = false;

            for (let t = 0; t < 28; t++) {
                // Prioritas 1: File langsung masuk ke rawTempPath
                if (fs.existsSync(rawTempPath) && fs.statSync(rawTempPath).size > 2048) {
                    sourcePhotoPath = rawTempPath;
                    isFromTempPath = true;
                    break;
                }

                // Prioritas 2 (Fallback setelah 1 detik): Cek apakah DCC menyimpan ke folder session default-nya
                if (useRemote && t >= 4 && t % 2 === 0) {
                    const lastRes = await jalankanDccRemote('/c get lastcaptured', 2000);
                    const candidate = lastRes.clean.replace(/^"|"$/g, "");
                    if (candidate && candidate !== prevLastCaptured && candidate !== "-" && candidate !== "?" && fs.existsSync(candidate)) {
                        const ext = path.extname(candidate).toLowerCase();
                        if ((ext === '.jpg' || ext === '.jpeg') && fs.statSync(candidate).size > 2048) {
                            sourcePhotoPath = candidate;
                            break;
                        }
                    }
                }
                await new Promise(r => setTimeout(r, 250));
            }

            if (!sourcePhotoPath) {
                isDccBusy = false;
                console.error("❌ [DCC] File tidak ditemukan. Log DCC:", outText);
                return reject(new Error("Kamera menjepret tapi file JPEG tidak diterima. Pastikan File Format di kamera Sony disetel ke JPEG (bukan RAW-only)."));
            }

            try {
                // Tunggu 150ms agar penulisan file oleh DCC benar-benar tuntas
                await new Promise(r => setTimeout(r, 150));

                let buf = await sharp(sourcePhotoPath).rotate().toBuffer();
                const meta = await sharp(buf).metadata();

                if (isPotret && meta.width > meta.height) {
                    buf = await sharp(buf).rotate(90).toBuffer();
                }
                if (isMirror) {
                    buf = await sharp(buf).flop().toBuffer();
                }

                await sharp(buf).jpeg({ quality: 92 }).toFile(finalTmpPath);
                fs.renameSync(finalTmpPath, finalFilePath);

                if (isFromTempPath && fs.existsSync(rawTempPath)) {
                    try { fs.unlinkSync(rawTempPath); } catch (_) {}
                }

                dccCameraConnected = true;
                isDccBusy = false;
                console.log(`✅ [DCC] Foto Sony/Nikon masuk: ${newFileName}`);
                io.emit('foto-baru', { namaFile: newFileName });
                resolve(newFileName);
            } catch (procErr) {
                isDccBusy = false;
                reject(procErr);
            }
        });
    });
}

expressApp.post('/capture', async (req, res) => {
    const { mirror, lvActive, mode, orientation, liveFramesBase64 } = req.body;
    global.lastCaptureMode = mode ? mode.toLowerCase() : 'wedding';
    if (mirror !== undefined) global.currentMirrorStatus = (mirror === true || mirror === 'true');

    const dbSet = safeReadJson(settingsPath, {});
    const isDual = dbSet.global?.dualCameraEnabled === true;
    const slotAktif = parseInt(dbSet.global?.activeCameraSlot) || 1;
    const activeEngine = (isDual && slotAktif === 2
        ? (dbSet.global?.cameraEngine2 || 'webcam')
        : (dbSet.global?.cameraEngine || 'canon')
    ).toLowerCase();

    let orientasiFinal = orientation;
    if (!orientasiFinal) {
        orientasiFinal = (dbSet.global?.cameraOrientation === 'portrait') ? 'potret' : 'lanskap';
    }
    global.currentOrientation = orientasiFinal;

    if (activeEngine === 'sony' || activeEngine === 'nikon') {
        const isPotret = (orientasiFinal === 'potret' || orientasiFinal === 'portrait');
        const isMirror = (global.currentMirrorStatus === true);
        res.status(200).json({ success: true, engine: activeEngine });

        jepretViaDigiCamControl(isPotret, isMirror, liveFramesBase64).catch(err => {
         console.error(`❌ [CAPTURE ${activeEngine.toUpperCase()}] Gagal:`, err.message);
         io.emit('capture-error', {
             engine: activeEngine,
             message: err.message || `Kamera ${activeEngine.toUpperCase()} gagal menjepret via USB.`
         });
     });
        return;
    }
// 2. JALUR CANON UNIVERSAL (EDSDK + AUTO-FALLBACK DIGICAMCONTROL UNTUK SERI LAWAS)
    if (activeEngine === 'canon' && !activeCamera && canonUsingDccFallback) {
        const isPotret = (orientasiFinal === 'potret' || orientasiFinal === 'portrait');
        const isMirror = (global.currentMirrorStatus === true);
        res.status(200).json({ success: true, engine: 'canon-dcc' });
        jepretViaDigiCamControl(isPotret, isMirror, liveFramesBase64).catch(err => {
            io.emit('capture-error', { engine: 'canon', message: err.message });
        });
        return;
    }

    const isLivePhotoOn = (dbSet.global?.livePhotoEnabled === true || dbSet.global?.livePhotoEnabled === "true");
    global.lastCapturedLiveFrames = isLivePhotoOn && global.liveViewFrames ? [...global.liveViewFrames] : null;

    res.status(200).json({ success: true, engine: 'canon' });
    if (lvActive) {
        stopLiveView();
        await new Promise(r => setTimeout(r, 600));
    }

   if (activeCamera) {
     console.log(`[API] 📸 JEPRET CANON! (Mode: ${global.lastCaptureMode})`);
     // Prioritas 1: TakePicture klasik (paling stabil untuk 600D, 7D, 60D, 5D, dan semua DSLR Canon)
     let errShot = EdsSendCommand(activeCamera, kEdsCameraCommand_TakePicture, 0);

     // Jika kamera sempat sibuk (0x81) tepat setelah stopLiveView, tunggu sebentar lalu ulangi
     if (errShot === 0x00000081) {
         await new Promise(r => setTimeout(r, 350));
         errShot = EdsSendCommand(activeCamera, kEdsCameraCommand_TakePicture, 0);
     }

     // Prioritas 2 (Cadangan khusus EOS R / mirrorless jika TakePicture ditolak)
     if (errShot !== 0) {
         const kCmdPressShutter = 0x00000004;
         let errAlt = EdsSendCommand(activeCamera, kCmdPressShutter, 3);
         if (errAlt === 0) {
             await new Promise(r => setTimeout(r, 150));
             EdsSendCommand(activeCamera, kCmdPressShutter, 0);
         } else {
             console.error(`❌ [CANON SHUTTER ERROR] TakePicture: 0x${errShot.toString(16)} | Alt: 0x${errAlt.toString(16)}`);
             io.emit('capture-error', {
                 engine: 'canon',
                 message: `Kamera Canon gagal menjepret (Kode 0x${errShot.toString(16)}). Pastikan lensa fokus/MF & mode dial di M.`
             });
         }
     }
 } else {
        io.emit('capture-error', {
            engine: 'canon',
            message: 'Kamera Canon belum terhubung. Klik "Scan Ulang Kamera" di Dashboard.'
        });
    }
});
// =======================================================
// [FIXED] ENDPOINT PENERIMA FOTO DARI WEBCAM (ANTI-BLANK SAAT MIRROR)
// =======================================================
expressApp.post('/api/upload-webcam', async (req, res) => {
    try {
        const { imageBase64, isMirrored, liveFramesBase64 } = req.body;
        if (!imageBase64) return res.status(400).json({ success: false, message: "Tidak ada gambar dari webcam" });

        const base64Data = imageBase64.replace(/^data:image\/\w+;base64,/, "");
        const buffer = Buffer.from(base64Data, 'base64');

        const newFileName = `foto_${9999999999999 - Date.now()}_mentah.jpg`;
        
        if (liveFramesBase64 && liveFramesBase64?.length > 0) {
            if (!global.liveFramesByPhoto) global.liveFramesByPhoto = {};
            const framesBuffer = liveFramesBase64.map(b64 => 
                Buffer.from(b64.replace(/^data:image\/\w+;base64,/, ""), 'base64')
            );
            global.liveFramesByPhoto[newFileName] = {
    buffer: framesBuffer,
    isMirrored: isMirrored,
    isWebcam: true
};
        }

        const sessionDir = path.join(uploadDir, activeSessionId);
        if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });
        const finalFilePath = path.join(sessionDir, newFileName);
        const finalTmpPath = finalFilePath + '.tmp';
        if (isMirrored) {
            const flippedBuf = await sharp(buffer).flop().jpeg({ quality: 92 }).toBuffer();
            fs.writeFileSync(finalTmpPath, flippedBuf);
            fs.renameSync(finalTmpPath, finalFilePath);
            console.log(`✅ FOTO WEBCAM (MIRRORED) MASUK: ${newFileName}`);
        } else {
            fs.writeFileSync(finalTmpPath, buffer);
            fs.renameSync(finalTmpPath, finalFilePath);
            console.log(`✅ FOTO WEBCAM MASUK: ${newFileName}`);
        }

        io.emit('foto-baru', { namaFile: newFileName });
        res.json({ success: true, fileName: newFileName });
    } catch (error) {
        console.error("Error upload webcam:", error);
        res.status(500).json({ success: false, message: error.message });
    }
});
// =======================================================
// [BARU] HOT FOLDER WATCHER (Pendeteksi Jepretan Otomatis)
// =======================================================
const watcher = chokidar.watch(watchFolder, {
    ignored: /(^|[\/\\])\../,
    persistent: true,
    awaitWriteFinish: {
        stabilityThreshold: 500, // Tunggu 500ms hingga file selesai ditulis oleh kamera
        pollInterval: 100
    }
});

watcher.on('add', (filePath) => {
    if (filePath.toLowerCase().endsWith('.jpg') || filePath.toLowerCase().endsWith('.png')) {
        const newFileName = `foto_${9999999999999 - Date.now()}_mentah.jpg`;
        const sessionDir = path.join(uploadDir, activeSessionId);
        if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });
        
        const finalFilePath = path.join(sessionDir, newFileName);

        try {
            const finalTmpPath = finalFilePath + '.tmp';
            fs.copyFileSync(filePath, finalTmpPath);
            fs.renameSync(finalTmpPath, finalFilePath);
           try { fs.unlinkSync(filePath); } catch (_) {}
            
            console.log(`📸 [HOT FOLDER] Shutter Fisik Ditekan! Foto masuk: ${newFileName}`);
            
            // 1. Pancarkan sinyal WebSocket ke UI
            io.emit('foto-baru', { namaFile: newFileName });

            // 2. Kirim sinyal IPC langsung ke Jendela Electron (Frontend HTML)
            BrowserWindow.getAllWindows().forEach(win => {
                win.webContents.send('shutter-fisik-ditekan', { 
                    namaFile: newFileName, 
                    url: `/uploads/${activeSessionId}/${newFileName}` 
                });
            });
        } catch (err) {
            console.error("❌ Gagal memproses file dari Hot Folder:", err);
        }
    }
});

// =======================================================
// 8. MESIN PENGURUS FILE FOTO (EVENT CALLBACK NATIVE)
// =======================================================
const callbackPenarikFoto = koffi.register((inEvent, inRef, inContext) => {
    if (inEvent === 0x0208) { // 0x0208 = Event file foto baru dibuat dari Kamera Canon
        const itemInfo = Buffer.alloc(512);
        EdsGetDirectoryItemInfo(inRef, itemInfo);
        const fileSize = itemInfo.readUInt32LE(0); 

        const newFileName = `foto_${9999999999999 - Date.now()}_mentah.jpg`;
        const tempFilePath = path.join(tempDir, newFileName);
        if (!global.liveFramesByPhoto) global.liveFramesByPhoto = {};
        global.liveFramesByPhoto[newFileName] = {
            buffer: global.lastCapturedLiveFrames || [],
            isMirrored: global.currentMirrorStatus
        };
        const sessionDir = path.join(uploadDir, activeSessionId);
        if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });
        
        const finalFilePath = path.join(sessionDir, newFileName);

        let stream = [null];
        const statusStream = EdsCreateFileStream(tempFilePath, 1, 2, stream);
        if (statusStream !== 0) return 0;

        EdsDownload(inRef, fileSize, stream[0]);
EdsDownloadComplete(inRef);
EdsRelease(stream[0]);
EdsRelease(inRef);

        console.log(`📥 MENGUNDUH DARI KAMERA: ${newFileName} (Menuju sesi: ${activeSessionId})`);
        
        // Fungsi pembantu untuk mengirim sinyal ke UI
        const notifyUI = () => {
            io.emit('foto-baru', { namaFile: newFileName });
            
            // Send sinyal ke frontend bahwa shutter fisik telah menjepret
            BrowserWindow.getAllWindows().forEach(win => {
                win.webContents.send('shutter-fisik-ditekan', { 
                    namaFile: newFileName, 
                    url: `/uploads/${activeSessionId}/${newFileName}` 
                });
            });
        };

       const isPotret = (global.currentOrientation === 'potret' || global.currentOrientation === 'portrait');
        const isMirror = (global.currentMirrorStatus === true);
        const finalTmpPath = finalFilePath + '.tmp';

        if (isPotret || isMirror) {
            (async () => {
                try {
                    let imgBuffer = fs.readFileSync(tempFilePath);
                    if (isPotret) {
                        imgBuffer = await sharp(imgBuffer).rotate(90).toBuffer();
                    }
                    if (isMirror) {
                        imgBuffer = await sharp(imgBuffer).flop().toBuffer();
                    }
                    // Tulis dulu ke .tmp sampai 100% utuh, baru rename ke .jpg agar tidak terbaca separuh!
                    await sharp(imgBuffer).jpeg({ quality: 92 }).toFile(finalTmpPath);
                    fs.renameSync(finalTmpPath, finalFilePath);
                    if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
                    console.log(`✅ FOTO CANON SIAP (Potret: ${isPotret}, Mirror: ${isMirror}): ${newFileName}`);
                    notifyUI();
                } catch (err) {
                    console.error("❌ Gagal memproses orientasi/mirror Canon:", err);
                    try { fs.renameSync(tempFilePath, finalFilePath); } catch (_) {}
                    notifyUI();
                }
            })();
        } else {
            fs.renameSync(tempFilePath, finalFilePath);
            console.log(`✅ FOTO MASUK NORMAL: ${newFileName}`);
            notifyUI();
        }
    }
    return 0; 
}, koffi.pointer(EdsObjectEventHandler));

// =======================================================
// 9. 🎞️ MESIN MERAKIT COLLAGE & PHOTOBOX 
// =======================================================
expressApp.get('/api/photobox-raws', (req, res) => {
    try {
        const sessionDir = path.join(uploadDir, activeSessionId);
        if (!fs.existsSync(sessionDir)) return res.json({ success: true, files: [] });

        const files = fs.readdirSync(sessionDir)
            .filter(f => f.endsWith('_mentah.jpg'))
            .map(f => {
                const stat = fs.statSync(path.join(sessionDir, f));
                return { name: f, file: `/uploads/${activeSessionId}/${f}`, mtime: stat.mtime.getTime(), size: stat.size };
            })
            .filter(item => item.size > 2048) // Abaikan file kosong/belum selesai ditulis
            .sort((a, b) => b.mtime - a.mtime)
            .slice(0, 25);

        res.json({ success: true, files: files });
    } catch (err) { res.json({ success: false, message: err.message }); }
});
// =======================================================
// 🪄 API AI BOOTH PRO (TRUE FACE-LOCK & SCENE TRANSFORMATION)
// =======================================================
expressApp.post('/api/generate-ai', async (req, res) => {
    try {
        const { sessionId, fileName, styleId } = req.body;
        if (!sessionId || !fileName || !styleId) throw new Error("Data tidak lengkap!");

        const sessionDir = path.join(uploadDir, sessionId);
        const inputPath = path.join(sessionDir, fileName);

        if (!fs.existsSync(inputPath)) throw new Error("Foto mentah tidak ditemukan di disk!");

        const falApiKey = "fal_sk_c88a3db8c7a3425f950e08818408c3a5:4a0b04e304e924a1c94f54e749c72aab";
        const meta = await sharp(inputPath).metadata();
        const isPortraitImg = (meta.height > meta.width);
        const targetW = isPortraitImg ? 896 : 1152;
        const targetH = isPortraitImg ? 1152 : 896;
        const imageSizeParam = isPortraitImg ? "portrait_4_3" : "landscape_4_3";

        // Siapkan gambar asli yang jernih
        const resizedBuffer = await sharp(inputPath)
            .resize({ width: targetW, height: targetH, fit: 'cover' })
            .jpeg({ quality: 92 })
            .toBuffer();

        const sourceDataUrl = `data:image/jpeg;base64,${resizedBuffer.toString('base64')}`;
        const outputName = `ai_hasil_${sessionId}.jpg`;
        const outputPath = path.join(sessionDir, outputName);

        // Fungsi 1: Panggil Fal.ai Endpoint
        const callFal = async (endpoint, payload) => {
            const response = await fetch(`https://fal.run/${endpoint}`, {
                method: 'POST',
                headers: { 'Authorization': `Key ${falApiKey}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            if (!response.ok) {
                const errText = await response.text();
                throw new Error(`Fal.ai (${endpoint}): ${errText}`);
            }
            return await response.json();
        };

        // Fungsi 2: Unduh URL Gambar menjadi Buffer
        const downloadBuffer = async (url) => {
            const r = await fetch(url);
            return Buffer.from(await r.arrayBuffer());
        };

        // =========================================================================
        // DAFTAR TEMA AI (MENGUBAH SUASANA BACKGROUND & BAJU TANPA KATA HALUSINASI)
        // =========================================================================
        // Catatan: JANGAN gunakan kata "glasses" atau "hijab" di prompt agar AI tidak menggambar kacamata palsu!
        const styleConfigs = {
            // --- KATEGORI A: REALISTIC TELEPORT & COSPLAY (PAKAI FACE-LOCK 100% MIRIP) ---
            'bg_tokyo': {
                mode: 'faceswap_scene',
                strength: 0.72,
                prompt: "cinematic portrait of a person in stylish streetwear jacket standing in Shibuya Tokyo neon street at night, glowing Japanese neon signs, bokeh lights, rain reflections, photorealistic, 8k resolution, masterpiece"
            },
            'bg_paris': {
                mode: 'faceswap_scene',
                strength: 0.72,
                prompt: "cinematic portrait of a person wearing elegant Parisian autumn outfit in front of Eiffel Tower in Paris during golden hour sunset, warm dreamy lighting,カフェ background bokeh, photorealistic, 8k"
            },
            'bg_korea': {
                mode: 'faceswap_scene',
                strength: 0.70,
                prompt: "high-end Korean drama actor profile portrait in Seoul palace garden with blooming pink cherry blossoms, wearing luxury modern Korean outfit, soft dreamy lighting, photorealistic, 8k"
            },
            'bg_beach': {
                mode: 'faceswap_scene',
                strength: 0.72,
                prompt: "cinematic portrait of a person wearing tropical summer outfit at Bali sunset beach club, palm trees, golden ocean waves, warm sunlight glow, photorealistic, 8k"
            },
            'cyberpunk': {
                mode: 'faceswap_scene',
                strength: 0.74,
                prompt: "futuristic Cyberpunk 2077 character portrait wearing glowing high-tech cybernetic armor jacket in a neon sci-fi city at night, magenta and cyan rim lighting, photorealistic cinematic render"
            },
            'korean_studio': {
                mode: 'faceswap_scene',
                strength: 0.65,
                prompt: "professional K-pop idol studio portrait photography, wearing stylish designer blazer, clean aesthetic pastel studio backdrop with dramatic softbox lighting, sharp focus, 8k"
            },

            // --- KATEGORI B: ILLUSTRATION & 3D STYLIZED (WAJAH MIRIP + BACKGROUND BERUBAH) ---
            'anime_3d': {
                mode: 'stylized_keep_face',
                strength: 0.58,
                prompt: "3D Disney Pixar animated movie character, smooth stylized 3D render, expressive eyes, wearing colorful animated adventure outfit, magical glowing Pixar fantasy background, soft studio lighting, no glasses unless worn in original photo"
            },
            'clay_3d': {
                mode: 'stylized_keep_face',
                strength: 0.60,
                prompt: "Aardman stop-motion plasticine claymation figure, handmade sculpted clay texture, miniature diorama background, cute tactile clay art style, soft studio lighting"
            },
            'vintage_90s': {
                mode: 'stylized_keep_face',
                strength: 0.60,
                prompt: "1990s Studio Ghibli anime illustration, hand-drawn cel-shaded anime character, wearing anime outfit, scenic painted anime sky and clouds background, nostalgic retro anime aesthetic"
            },
            'comic_book': {
                mode: 'stylized_keep_face',
                strength: 0.60,
                prompt: "Marvel superhero comic book illustration, bold black ink outlines, halftone pop-art background with dramatic action lines, vibrant comic coloring"
            },
            'watercolor': {
                mode: 'stylized_keep_face',
                strength: 0.58,
                prompt: "artistic watercolor and ink portrait painting on textured canvas, expressive colorful watercolor splashes background, soft brush strokes masterpiece"
            },
            'gta_style': {
                mode: 'stylized_keep_face',
                strength: 0.60,
                prompt: "Grand Theft Auto V official loading screen artwork, stylized digital vector painting, wearing cool street outfit, Miami sunset palm trees background, bold cel-shaded shadows"
            }
        };

        // Fungsi Inti Pemroses 1 Gaya
        const processSingleStyle = async (targetStyleKey) => {
            const cfg = styleConfigs[targetStyleKey] || styleConfigs['anime_3d'];

            // 1. Generate perubahan suasana, pakaian, & bentuk tubuh dengan FLUX Img2Img
            console.log(`🎨 [AI BOOTH] Merender suasana & tubuh untuk style: ${targetStyleKey}...`);
            const genData = await callFal('fal-ai/flux/dev/image-to-image', {
                image_url: sourceDataUrl,
                prompt: cfg.prompt,
                strength: cfg.strength,
                num_inference_steps: 24,
                guidance_scale: 3.5,
                image_size: imageSizeParam,
                enable_safety_checker: false,
                safety_tolerance: "5"
            });

            const baseGeneratedUrl = genData?.images?.[0]?.url;
            if (!baseGeneratedUrl) throw new Error("Gagal merender gambar dasar AI.");

            // 2. JIKA MODE REALISTIC / TELEPORT: Jahit kembali 100% Wajah Asli menggunakan fal-ai/face-swap!
            // Ini menjamin suasana & baju berubah total sesuai tema, TAPI wajah 100% wajah asli pengunjung!
            if (cfg.mode === 'faceswap_scene') {
                try {
                    console.log(`👤 [AI BOOTH] Mengunci kemiripan wajah asli 100% (Face-Lock)...`);
                    const swapData = await callFal('fal-ai/face-swap', {
                        base_image_url: baseGeneratedUrl, // Gambar dengan suasana & baju baru
                        swap_image_url: sourceDataUrl     // Wajah asli dari jepretan kamera
                    });
                    if (swapData?.image?.url) {
                        return await downloadBuffer(swapData.image.url);
                    }
                } catch (swapErr) {
                    console.warn("⚠️ Face-swap dilewati (mungkin wajah miring), menggunakan hasil FLUX langsung:", swapErr.message);
                }
            }

            return await downloadBuffer(baseGeneratedUrl);
        };

        // ==========================================================
        // EKSEKUSI: APAKAH 4-GRID MULTI-UNIVERSE ATAU 1 FOTO?
        // ==========================================================
        if (styleId === 'multi_4grid') {
            console.log(`🌌 [AI BOOTH] Merakit 4-in-1 Multi-Universe secara paralel...`);
            const [bufTokyo, bufPixar, bufAnime] = await Promise.all([
                processSingleStyle('bg_tokyo'),
                processSingleStyle('anime_3d'),
                processSingleStyle('vintage_90s')
            ]);

            const slotW = Math.round(targetW / 2);
            const slotH = Math.round(targetH / 2);
            const pad = 24;
            const totalW = (slotW * 2) + (pad * 3);
            const totalH = (slotH * 2) + (pad * 3) + 80;

            const [s1, s2, s3, s4] = await Promise.all([
                sharp(resizedBuffer).resize(slotW, slotH, { fit: 'cover' }).toBuffer(),
                sharp(bufTokyo).resize(slotW, slotH, { fit: 'cover' }).toBuffer(),
                sharp(bufPixar).resize(slotW, slotH, { fit: 'cover' }).toBuffer(),
                sharp(bufAnime).resize(slotW, slotH, { fit: 'cover' }).toBuffer()
            ]);

            const bgCanvasSvg = `<svg width="${totalW}" height="${totalH}"><rect width="100%" height="100%" fill="#fdf8f9"/><text x="50%" y="${totalH - 28}" text-anchor="middle" font-family="sans-serif" font-size="30" font-weight="bold" fill="#9e4261">✨ LACASABOOTH.ID — AI MULTI-UNIVERSE ✨</text></svg>`;

            await sharp(Buffer.from(bgCanvasSvg))
                .composite([
                    { input: s1, left: pad, top: pad },
                    { input: s2, left: (pad * 2) + slotW, top: pad },
                    { input: s3, left: pad, top: (pad * 2) + slotH },
                    { input: s4, left: (pad * 2) + slotW, top: (pad * 2) + slotH }
                ])
                .jpeg({ quality: 92 })
                .toFile(outputPath);
        } else {
            const finalBuffer = await processSingleStyle(styleId);
            fs.writeFileSync(outputPath, finalBuffer);
        }

        // Kirim hasil ke layar detik ini juga!
        const localUrl = `http://${getLocalIP()}:3000/uploads/${sessionId}/${outputName}`;
        res.json({ 
            success: true, 
            fileUrl: `/uploads/${sessionId}/${outputName}`,
            driveLink: localUrl
        });

        // Upload ke GDrive di latar belakang
        (async () => {
            try {
                const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
                const isOnlineMode = settings.global?.cloudStorage !== false;
               const parentFolderId = (settings.global?.driveParentFolderId || "").trim();
if (isOnlineMode && typeof uploadToDrive === 'function' && parentFolderId) {
                    const uploadedUrl = await uploadToDrive(outputPath, `AIBooth_${sessionId}`, parentFolderId);
                    if (uploadedUrl) io.emit('ai-drive-ready', { sessionId, url: uploadedUrl });
                }
                if (uploadedUrl) simpanLinkSesi(sessionId, uploadedUrl, `/uploads/${sessionId}/${outputName}`);
            } catch (e) {}
        })();

    } catch (error) {
        console.error("Error Generate AI:", error);
        res.status(500).json({ success: false, message: error.message });
    }
});
// =======================================================
// 🏃‍♂️ API KHUSUS SPORT BOOTH (SIMPAN BATCH GRADED PHOTOS & UPLOAD G-DRIVE)
// =======================================================
expressApp.post('/api/generate-sportbooth', async (req, res) => {
    try {
        const { sessionId, imagesBase64 } = req.body;
        const lockedSessionId = sessionId || activeSessionId;
        if (!imagesBase64 || !Array.isArray(imagesBase64) || imagesBase64.length === 0) {
            return res.status(400).json({ success: false, message: "Tidak ada foto untuk diproses." });
        }

        const sessionDir = path.join(uploadDir, lockedSessionId);
        if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

        const savedFileUrls = [];
        const savedFilePaths = [];

        for (let i = 0; i < imagesBase64.length; i++) {
            const b64 = imagesBase64[i].replace(/^data:image\/\w+;base64,/, "");
            const buf = Buffer.from(b64, 'base64');
            const outName = `sport_${lockedSessionId}_${i + 1}.jpg`;
            const outPath = path.join(sessionDir, outName);
            fs.writeFileSync(outPath, buf);
            savedFileUrls.push(`/uploads/${lockedSessionId}/${outName}`);
            savedFilePaths.push(outPath);
        }
        catatSesiSelesaiKeAnalitik(lockedSessionId, 'sportbooth');
        res.json({
            success: true,
            files: savedFileUrls,
            driveLink: "processing"
        });

        // Upload ke Google Drive di Latar Belakang (Mendukung Mode Per Sesi & Mode 1 Folder Campur)
        (async () => {
            try {
                const settings = safeReadJson(settingsPath, {});
                const isOnlineMode = settings.global?.cloudStorage !== false;
                const driveFolderMode = settings.global?.driveFolderMode || "per_session";
                const parentFolderId = (settings.global?.driveParentFolderId || "").trim();
                const mixedFolderId = (settings.global?.driveMixedFolderId || "").trim();
                const isMixedMode = (driveFolderMode === 'single_mixed');
                const targetRootId = isMixedMode ? (mixedFolderId || parentFolderId) : (parentFolderId || mixedFolderId);

                if (isOnlineMode && typeof uploadToDrive === 'function' && targetRootId) {
                    const now = new Date();
                    const namaBulan = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
                    const tglSingkat = `${String(now.getDate()).padStart(2, '0')}${namaBulan[now.getMonth()]}`;
                    const jamSingkat = `${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;
                    const detikSingkat = String(now.getSeconds()).padStart(2, '0');
                    const driveFolderName = `Sport_${tglSingkat}_${jamSingkat}_${detikSingkat}`;
                    const reverseKey = String(99999999 - Math.floor((Date.now() - 1735689600000) / 1000)).padStart(8, '0');

                    let finalFolderLink = `https://drive.google.com/drive/folders/${targetRootId}`;

                    for (let i = 0; i < savedFilePaths.length; i++) {
                        const cleanName = isMixedMode
                            ? `${reverseKey}_${tglSingkat}_${jamSingkat}-${detikSingkat}_SPORT_${i + 1}.jpg`
                            : `Sport_Foto_${i + 1}_${jamSingkat}.jpg`;
                        const tempCleanPath = path.join(tempDir, cleanName);
                        fs.copyFileSync(savedFilePaths[i], tempCleanPath);
                        const link = await uploadToDrive(tempCleanPath, isMixedMode ? null : driveFolderName, targetRootId);
                        if (link) finalFolderLink = link;
                        if (fs.existsSync(tempCleanPath)) try { fs.unlinkSync(tempCleanPath); } catch (_) {}
                    }
                    simpanLinkSesi(lockedSessionId, finalFolderLink, savedFileUrls[0] || '');
                    io.emit('qr-ready', { sessionId: lockedSessionId, url: finalFolderLink });
                } else {
                    const ipLokal = getLocalIP();
                    io.emit('qr-ready', { sessionId: lockedSessionId, url: `http://${ipLokal}:3000${savedFileUrls[0]}` });
                }
            } catch (err) {
                console.error("Error upload Sportbooth ke G-Drive:", err.message);
            }
        })();
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

expressApp.post('/api/generate-photobox', async (req, res) => {
    try {
        // 🔥 1. GEMBOK SESI SAAT INI AGAR ANTI-BENTROK DENGAN SESI BERIKUTNYA!
const lockedSessionId = req.body.sessionId || activeSessionId;

        let db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
        let templateData = null;
        for (let formatKey in db) {
            const foundTemplate = db[formatKey].find(t => t.id === req.body.templateId);
            if (foundTemplate) { templateData = foundTemplate; break; }
        }
        if (!templateData) return res.status(400).json({ success: false, message: "Template tidak ditemukan!" });
        
        // GUNAKAN lockedSessionId MULAI DARI SINI SAMPAI BAWAH
        const sessionDir = path.join(uploadDir, lockedSessionId);
        let statusRotasiFoto = []; 
        
        const prosesFotoPromises = req.body.selectedPhotos.map(async (fotoName, i) => {
            const coord = templateData.layout.coords[i];
            const w = coord.width || templateData.layout.width;
            const h = coord.height || templateData.layout.height;
            
            const rawPhotoPath = path.join(sessionDir, fotoName);
            let imgPipeline = sharp(rawPhotoPath);
            const meta = await imgPipeline.metadata();
            
            let imgW = meta.width;
            let imgH = meta.height;
            let needsRot = false;
            
            if (req.body.orientation === 'potret' && imgW > imgH) {
                imgPipeline = imgPipeline.rotate(90); 
                needsRot = true;
                imgW = meta.height;
                imgH = meta.width; 
            }
            statusRotasiFoto[i] = needsRot;

            // 1. BACA NILAI GESER (X, Y) DAN ZOOM DARI FRONTEND
            let offX = 50, offY = 50, zoomFactor = 1.0;
            if (req.body.customOffsets && req.body.customOffsets[i]) {
                offX = parseFloat(req.body.customOffsets[i].x);
                offY = parseFloat(req.body.customOffsets[i].y);
                zoomFactor = parseFloat(req.body.customOffsets[i].zoom) || 1.0;
                if (isNaN(offX)) offX = 50;
                if (isNaN(offY)) offY = 50;
                zoomFactor = Math.max(1.0, Math.min(3.0, zoomFactor));
            }

            // 2. KALKULASI UKURAN GAMBAR SETELAH DI-ZOOM
            const baseScale = Math.max(w / imgW, h / imgH);
            const finalScale = baseScale * zoomFactor;
            const scaledW = Math.max(w, Math.round(imgW * finalScale));
            const scaledH = Math.max(h, Math.round(imgH * finalScale));

            let cropX = Math.round((scaledW - w) * (offX / 100));
            let cropY = Math.round((scaledH - h) * (offY / 100));

            cropX = Math.max(0, Math.min(cropX, scaledW - w));
            cropY = Math.max(0, Math.min(cropY, scaledH - h));

            imgPipeline = imgPipeline
                .resize(scaledW, scaledH) 
                .extract({ left: cropX, top: cropY, width: w, height: h });

            if (req.body.effect) {
                const ef = req.body.effect;
                if (ef === 'monochrome') {
                    imgPipeline = imgPipeline.grayscale().linear(1.2, -10);
                } else if (ef === 'sepia') {
                    imgPipeline = imgPipeline.recomb([[0.393, 0.769, 0.189], [0.349, 0.686, 0.168], [0.272, 0.534, 0.131]]);
                } else if (ef === 'soft') {
                    imgPipeline = imgPipeline.modulate({ brightness: 1.12, saturation: 1.25 }).linear(0.92, 10);
                } else if (ef === 'warm') {
                    imgPipeline = imgPipeline.recomb([[1.12, 0.05, 0.0], [0.0, 1.02, 0.0], [0.0, 0.0, 0.88]]).modulate({ brightness: 1.05, saturation: 1.15 });
                } else if (ef === 'cool') {
                    imgPipeline = imgPipeline.recomb([[0.90, 0.0, 0.0], [0.0, 1.02, 0.05], [0.05, 0.08, 1.15]]).modulate({ brightness: 1.04 });
                } else if (ef === 'retro') {
                    imgPipeline = imgPipeline.modulate({ brightness: 1.06, saturation: 0.82 }).recomb([[1.08, 0.06, 0.0], [0.02, 1.0, 0.02], [0.04, 0.04, 0.90]]);
                } else if (ef === 'vivid') {
                    imgPipeline = imgPipeline.modulate({ brightness: 1.04, saturation: 1.45 }).linear(1.15, -12);
                }
            }
            const processedPhoto = await imgPipeline.toBuffer();
            return { input: processedPhoto, top: coord.y, left: coord.x };
        });

        let komposisi = await Promise.all(prosesFotoPromises);
        
        // Tambahkan layer Frame Utama
        const frameFilePath = path.join(frameDir, `${req.body.templateId}.png`);
        komposisi.push({ input: frameFilePath, top: 0, left: 0 });
        
        const frameMeta = await sharp(frameFilePath).metadata();
        const canvasFullW = frameMeta.width || 1200;
        const canvasFullH = frameMeta.height || 1800;

        // 3. [BARU] RENDER OVERLAY STIKER JIKA ADA STIKER DARI FRONTEND
        if (req.body.stickers && Array.isArray(req.body.stickers) && req.body.stickers.length > 0) {
            for (const stk of req.body.stickers) {
                try {
                    if (stk.dataUrl) {
                        const stkB64 = stk.dataUrl.replace(/^data:image\/\w+;base64,/, "");
                        const stkBuf = Buffer.from(stkB64, 'base64');
                        const stkSize = Math.round((stk.sizePct || 12) / 100 * canvasFullW);
                        const resizedStk = await sharp(stkBuf).resize(stkSize, stkSize, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).toBuffer();
                        const leftPos = Math.max(0, Math.min(canvasFullW - stkSize, Math.round((stk.xPct / 100) * canvasFullW - (stkSize / 2))));
                        const topPos = Math.max(0, Math.min(canvasFullH - stkSize, Math.round((stk.yPct / 100) * canvasFullH - (stkSize / 2))));
                        komposisi.push({ input: resizedStk, left: leftPos, top: topPos });
                    }
                } catch (stkErr) {
                    console.error("Gagal merender stiker:", stkErr.message);
                }
            }
        }

        const outputName = `foto_${lockedSessionId}_hasil.jpg`;
        const outputPath = path.join(sessionDir, outputName);

        // ==========================================
        // 2. BACA PENGATURAN DRIVE & CETAK QR DI FOTO
        // ==========================================
        const savedLiveFrames = global.liveFramesByPhoto ? Object.assign({}, global.liveFramesByPhoto) : {};
        global.liveFramesByPhoto = {};

        const settings = safeReadJson(settingsPath, {});
        const gSet = settings.global || {};

        let isOnlineMode = gSet.cloudStorage !== undefined ? gSet.cloudStorage : true;
        let driveFolderMode = gSet.driveFolderMode || "per_session";
        let parentFolderId = (gSet.driveParentFolderId || "").trim();
        let mixedFolderId = (gSet.driveMixedFolderId || "").trim();

        const dashLive = (gSet.livePhotoEnabled === true || gSet.livePhotoEnabled === "true");
        const dashGif = (gSet.photoGifEnabled === true || gSet.photoGifEnabled === "true");
        let isLivePhotoOn = dashLive && (req.body.livePhoto !== false);
        let isPhotoGifOn = dashGif && (req.body.photoGif !== false);
        let uploadRawPhotos = gSet.uploadRawPhotos !== undefined
            ? (gSet.uploadRawPhotos === true || gSet.uploadRawPhotos === "true")
            : true;

        const now = new Date();
        const namaBulan = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
        const tglSingkat = `${String(now.getDate()).padStart(2, '0')}${namaBulan[now.getMonth()]}`;
        const jamSingkat = `${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;
        const detikSingkat = String(now.getSeconds()).padStart(2, '0');
        const driveFolderName = `Sesi_${tglSingkat}_${jamSingkat}_${detikSingkat}`;
        const reverseOrderKey = String(99999999 - Math.floor((Date.now() - 1735689600000) / 1000)).padStart(8, '0');

        const isMixedMode = (driveFolderMode === 'single_mixed');
        const targetRootFolderId = (isMixedMode ? (mixedFolderId || parentFolderId) : (parentFolderId || mixedFolderId)).trim();

        // Jika fitur "Cetak QR di Hasil Foto" aktif, siapkan link Drive SEBELUM merender gambar JPG
        const templateQrSlot = templateData.layout?.qrSlot || null;
        const printQrEnabled = (gSet.printQrEnabled === true) && (templateQrSlot?.enabled !== false);
        let preCreatedFolder = null;
        let instantDriveLink = null;

        if (printQrEnabled) {
            let qrUrlForPrint = null;
            if (isOnlineMode && targetRootFolderId) {
                if (isMixedMode) {
                    qrUrlForPrint = `https://drive.google.com/drive/folders/${targetRootFolderId}`;
                    instantDriveLink = qrUrlForPrint;
                } else {
                    try {
                        preCreatedFolder = await buatSubfolderSesiDrive(driveFolderName, targetRootFolderId);
                        if (preCreatedFolder) {
                            qrUrlForPrint = preCreatedFolder.link;
                            instantDriveLink = preCreatedFolder.link;
                        }
                    } catch (e) {
                        console.warn("⚠️ [PRINT QR] Gagal pre-create folder Drive, fallback ke link lokal:", e.message);
                    }
                }
            }
            if (!qrUrlForPrint) {
                qrUrlForPrint = `http://${getLocalIP()}:3000/uploads/${lockedSessionId}/${outputName}`;
            }

            try {
                const qrLayer = await buatBufferQrOverlay(qrUrlForPrint, canvasFullW, canvasFullH, gSet, templateQrSlot);
                komposisi.push(qrLayer);
            } catch (qrErr) {
                console.error("❌ [PRINT QR] Gagal menempelkan QR ke foto:", qrErr.message);
            }
        }

        // 🖼️ RENDER GAMBAR FOTO JPG (SUDAH TERMASUK STIKER & QR JIKA AKTIF)
        await sharp({ create: { width: canvasFullW, height: canvasFullH, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } })
            .composite(komposisi)
            .jpeg({ quality: 90, mozjpeg: true })
            .toFile(outputPath);

        const localFallbackUrl = `http://${getLocalIP()}:3000/uploads/${lockedSessionId}/${outputName}`;
        const initialLink = instantDriveLink || (isOnlineMode && targetRootFolderId ? "processing" : localFallbackUrl);
        catatSesiSelesaiKeAnalitik(lockedSessionId, activeEvent?.mode || req.body.mode || 'photobooth');
        // Simpan sebagai Sesi Terakhir untuk tombol "QR Foto Terakhir" di idle.html
        simpanSesiTerakhir({
            sessionId: lockedSessionId,
            fileUrl: `/uploads/${lockedSessionId}/${outputName}`,
            driveLink: initialLink === "processing" ? localFallbackUrl : initialLink,
            isDriveReady: Boolean(instantDriveLink),
            createdAt: new Date().toISOString()
        });

        let urlLivePhoto = isLivePhotoOn ? 'processing' : null;
        res.json({
            success: true,
            file: `/uploads/${lockedSessionId}/${outputName}`,
            driveLink: initialLink,
            livePhoto: urlLivePhoto
        });

        // =========================================================================
        // 👻 4. BACKGROUND TASK: PENAMAAN RAPI & UPLOAD G-DRIVE
        // =========================================================================
        (async () => {
            let pathGif = null;
            const namaGif = `live_${lockedSessionId}.gif`;
            let pathPhotoGif = null;
            const namaPhotoGif = `slideshow_${lockedSessionId}.gif`;

            const effectiveRootId = preCreatedFolder ? preCreatedFolder.id : targetRootFolderId;

            const uploadFileWithCleanName = async (sourceFilePath, cleanNamePerSession, cleanNameMixed) => {
                if (!fs.existsSync(sourceFilePath) || !effectiveRootId) return null;
                const finalUploadName = isMixedMode ? cleanNameMixed : cleanNamePerSession;
                const sessionTempDir = path.join(tempDir, `up_${lockedSessionId}`);
                if (!fs.existsSync(sessionTempDir)) fs.mkdirSync(sessionTempDir, { recursive: true });
                const finalTempClean = path.join(sessionTempDir, finalUploadName);

                try {
                    fs.copyFileSync(sourceFilePath, finalTempClean);
                    const folderArg = (isMixedMode || preCreatedFolder) ? null : driveFolderName;
                    const link = await uploadToDrive(finalTempClean, folderArg, effectiveRootId);
                    return link;
                } catch (e) {
                    console.error("❌ [UPLOAD TASK ERROR]:", e.message);
                    return null;
                } finally {
                    if (fs.existsSync(finalTempClean)) try { fs.unlinkSync(finalTempClean); } catch (_) {}
                }
            };

            // ---> TUGAS A: UPLOAD FOTO CETAK UTAMA & BUAT QR CODE
            const driveTask = (async () => {
                if (isOnlineMode && typeof uploadToDrive === 'function' && effectiveRootId) {
                    try {
                        const cleanMainSession = `1_Foto_Cetak_${jamSingkat}.jpg`;
                        const cleanMainMixed = `${reverseOrderKey}_${tglSingkat}_${jamSingkat}-${detikSingkat}_1_FOTO_CETAK.jpg`;

                        const folderLink = await uploadFileWithCleanName(outputPath, cleanMainSession, cleanMainMixed);
                        const finalLink = preCreatedFolder
                            ? preCreatedFolder.link
                            : (folderLink || `https://drive.google.com/drive/folders/${effectiveRootId}`);

                        simpanSesiTerakhir({
                            sessionId: lockedSessionId,
                            fileUrl: `/uploads/${lockedSessionId}/${outputName}`,
                            driveLink: finalLink,
                            isDriveReady: true
                        });
                        io.emit('qr-ready', { sessionId: lockedSessionId, url: finalLink });
                    } catch (err) {
                        const fallbackDrive = `https://drive.google.com/drive/folders/${effectiveRootId}`;
                        simpanSesiTerakhir({
                            sessionId: lockedSessionId,
                            fileUrl: `/uploads/${lockedSessionId}/${outputName}`,
                            driveLink: fallbackDrive,
                            isDriveReady: true
                        });
                        io.emit('qr-ready', { sessionId: lockedSessionId, url: fallbackDrive });
                    }
                } else {
                    io.emit('qr-ready', { sessionId: lockedSessionId, url: localFallbackUrl });
                }
            })();
            // ---> TUGAS B: FFMPEG (Merakit LIVE PHOTO)
            const gifTask = (async () => {
                if (isLivePhotoOn && req.body.selectedPhotos && req.body.selectedPhotos.length > 0) {
                    pathGif = path.join(sessionDir, namaGif);
                    const wAsli = frameMeta.width || 1200;
                    const hAsli = frameMeta.height || 1800;
                    const sf = 600 / wAsli; 
                    const canvasW = 600;
                    const canvasH = Math.round(hAsli * sf);

                    let ffmpegInputs = `-i "${path.join(frameDir, `${req.body.templateId}.png`).replace(/\\/g, '/')}" `;
                    let filterComplex = `color=c=white:s=${canvasW}x${canvasH}:d=2.5[bg0];`; 
                    let overlayChain = ``;
                    let foldersToClean = [];

                    const fsPromises = require('fs').promises; 

                    for (let i = 0; i < req.body.selectedPhotos.length; i++) {
                        const fotoName = req.body.selectedPhotos[i];
                        const slotDir = path.join(tempDir, `frames_${lockedSessionId}_slot_${i}`);
                        if (!fs.existsSync(slotDir)) fs.mkdirSync(slotDir, { recursive: true });
                        foldersToClean.push(slotDir);

                        let frameData = savedLiveFrames[fotoName];
                        let framesBuffer = frameData ? frameData.buffer : null;
                        let isMirrored = frameData ? frameData.isMirrored : false;
                        let isFallback = false;
                        
                        if (!framesBuffer || framesBuffer.length === 0) {
                            const fallbackImg = fs.readFileSync(path.join(sessionDir, fotoName));
                            framesBuffer = Array(50).fill(fallbackImg);
                            isFallback = true; 
                        }

                        const writePromises = framesBuffer.map((buf, idx) => {
                            return fsPromises.writeFile(path.join(slotDir, `frame_${String(idx).padStart(3, '0')}.jpg`), buf);
                        });
                        await Promise.all(writePromises);

                        ffmpegInputs += `-framerate 20 -i "${path.join(slotDir, 'frame_%03d.jpg').replace(/\\/g, '/')}" `;

                        const coord = templateData.layout.coords[i];
                        const sw = Math.round((coord.width || templateData.layout.width) * sf);
                        const sh = Math.round((coord.height || templateData.layout.height) * sf);
                        const sx = Math.round(coord.x * sf);
                        const sy = Math.round(coord.y * sf);

                        const isWebcamFrames = frameData && frameData.isWebcam === true;
const needsLvRot = (req.body.orientation === 'potret' && !isWebcamFrames && !isFallback);
const rotFilter = needsLvRot ? 'transpose=1,' : '';
const mirrorFilter = (isMirrored && !isWebcamFrames && !isFallback) ? 'hflip,' : '';

                        let offX = 50, offY = 50;
                        if (req.body.customOffsets && req.body.customOffsets[i]) {
                            offX = parseFloat(req.body.customOffsets[i].x);
                            offY = parseFloat(req.body.customOffsets[i].y);
                            if (isNaN(offX)) offX = 50;
                            if (isNaN(offY)) offY = 50;
                        }

                        offX = Math.max(0, Math.min(100, offX));
                        offY = Math.max(0, Math.min(100, offY));

                        const cx = `(in_w-${sw})*(${offX}/100)`;
                        const cy = `(in_h-${sh})*(${offY}/100)`;

                        filterComplex += `[${i+1}:v]${rotFilter}${mirrorFilter}scale=${sw}:${sh}:force_original_aspect_ratio=increase,crop=${sw}:${sh}:${cx}:${cy}[v${i+1}];`;
                        overlayChain += `[bg${i}][v${i+1}]overlay=x=${sx}:y=${sy}[bg${i+1}];`;
                    } 

                    filterComplex += `[0:v]scale=${canvasW}:${canvasH}[frame];`;
                    filterComplex += overlayChain;
                    const jumlahSlot = req.body.selectedPhotos.length;
                    filterComplex += `[bg${jumlahSlot}][frame]overlay=0:0,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5`;
                    
                    const outputPattern = pathGif.replace(/\\/g, '/');
                    const ffmpegPath = path.join(__dirname, 'ffmpeg.exe').replace('app.asar', 'app.asar.unpacked');
                    const ffmpegCmd = `"${ffmpegPath}" -y ${ffmpegInputs} -filter_complex "${filterComplex}" -loop 0 "${outputPattern}"`;

                    await new Promise((resolve) => {
                        exec(ffmpegCmd, (error) => {
                            if (!error) {
                                io.emit('gif-ready', { sessionId: lockedSessionId, url: `/uploads/${lockedSessionId}/${namaGif}` });
                            } else {
                                io.emit('gif-failed', { sessionId: lockedSessionId });
                            }
                            foldersToClean.forEach(folder => {
                                try { fs.rmSync(folder, { recursive: true, force: true }); } catch(e){}
                            });
                            resolve();
                        });
                    });
                }
            })();

            // ---> TUGAS C: FFMPEG (Merakit GIF SLIDESHOW DARI FOTO MENTAH)
            const photoGifTask = (async () => {
                if (isPhotoGifOn && req.body.selectedPhotos && req.body.selectedPhotos.length > 0) {
                    pathPhotoGif = path.join(sessionDir, namaPhotoGif);
                    const slotDir = path.join(tempDir, `slideshow_${lockedSessionId}`);
                    if (!fs.existsSync(slotDir)) fs.mkdirSync(slotDir, { recursive: true });

                    let fotoCount = 0;
                    for (const fotoName of req.body.selectedPhotos) {
                        const src = path.join(sessionDir, fotoName);
                        const dst = path.join(slotDir, `frame_${String(fotoCount).padStart(3, '0')}.jpg`);
                        if (fs.existsSync(src)) {
                            if (statusRotasiFoto[fotoCount]) {
                                await sharp(src).rotate(90).toFile(dst);
                            } else {
                                fs.copyFileSync(src, dst);
                            }
                            fotoCount++;
                        }
                    }

                    if (fotoCount > 0) {
                        const ffmpegPath = path.join(__dirname, 'ffmpeg.exe').replace('app.asar', 'app.asar.unpacked');
                        const ffmpegCmd = `"${ffmpegPath}" -y -framerate 1.5 -i "${path.join(slotDir, 'frame_%03d.jpg').replace(/\\/g, '/')}" -vf "scale=600:-1,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5" -loop 0 "${pathPhotoGif.replace(/\\/g, '/')}"`;

                        await new Promise((resolve) => {
                            exec(ffmpegCmd, (error) => {
                                if (!error) {
                                    io.emit('photo-gif-ready', { sessionId: lockedSessionId, url: `/uploads/${lockedSessionId}/${namaPhotoGif}` });
                                }
                                try { fs.rmSync(slotDir, { recursive: true, force: true }); } catch(e){}
                                resolve();
                            });
                        });
                    }
                }
            })();

            // ---> TUGAS D: UPLOAD FILE PENDUKUNG KE G-DRIVE DENGAN NAMA RAPI & TERURUT
            await Promise.all([driveTask, gifTask, photoGifTask]);
            
            if (isOnlineMode && typeof uploadToDrive === 'function' && targetRootFolderId) {
                if (isLivePhotoOn && pathGif && fs.existsSync(pathGif)) {
                    await uploadFileWithCleanName(
                        pathGif,
                        `2_Live_Photo_${jamSingkat}.gif`,
                        `${reverseOrderKey}_${tglSingkat}_${jamSingkat}-${detikSingkat}_2_LIVE_PHOTO.gif`
                    );
                }
                if (isPhotoGifOn && pathPhotoGif && fs.existsSync(pathPhotoGif)) {
                    await uploadFileWithCleanName(
                        pathPhotoGif,
                        `3_Animasi_GIF_${jamSingkat}.gif`,
                        `${reverseOrderKey}_${tglSingkat}_${jamSingkat}-${detikSingkat}_3_ANIMASI.gif`
                    );
                }

                if (uploadRawPhotos) {
                 const allRawFiles = fs.readdirSync(sessionDir).filter(f => f.endsWith('_mentah.jpg'));
                 for (let idxRaw = 0; idxRaw < allRawFiles.length; idxRaw++) {
                     const rawPath = path.join(sessionDir, allRawFiles[idxRaw]);
                     const nomorUrut = idxRaw + 1;
                     await uploadFileWithCleanName(
                         rawPath,
                         `Foto_Mentah_${nomorUrut}.jpg`,
                         `${reverseOrderKey}_${tglSingkat}_${jamSingkat}-${detikSingkat}_MENTAH_${nomorUrut}.jpg`
                     );
                 }
             } else {
                 console.log("⏭️ [G-DRIVE] Upload foto mentah dinonaktifkan (Hanya hasil template, Live Photo & GIF yang dikirim).");
             }
             try { fs.rmSync(path.join(tempDir, `up_${lockedSessionId}`), { recursive: true, force: true }); } catch (_) {}
            }
        })();
        
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
    }
});
// =======================================================
// 10. 🖨️ MESIN PRINTER & MANAJEMEN GALERI
// =======================================================
expressApp.get('/api/get-printers', (req, res) => {
    exec('powershell -NoProfile -Command "Get-CimInstance Win32_Printer | Select-Object -ExpandProperty Name"', { timeout: 6000 }, (error, stdout) => {
        if (error) {
            exec('wmic printer get name', { timeout: 5000 }, (err2, stdout2) => {
                if (err2) return res.json({ success: false, printers: [] });
                let printers = stdout2.split('\n').map(p => p.trim()).filter(p => p && p.toLowerCase() !== 'name');
                return res.json({ success: true, printers });
            });
            return;
        }
        let printers = stdout.split('\n').map(p => p.trim()).filter(p => p);
        res.json({ success: true, printers });
    });
});

// =======================================================
// 🖨️ HELPER AUTO-GENERATE KONFIGURASI IRFANVIEW (TERPISAH PER SLOT PRINTER)
// =======================================================
function ensureIrfanConfig(size = '4R', slot = 1, forceReset = false) {
    const suffix = (slot === 2) ? '_2' : '';
    const folderConfig = (size === 'A4')
        ? path.join(userDataPath, `irfan_config_A4${suffix}`)
        : path.join(userDataPath, `irfan_config_4R${suffix}`);

    if (!fs.existsSync(folderConfig)) {
        fs.mkdirSync(folderConfig, { recursive: true });
    }

    const iniPath = path.join(folderConfig, 'i_view64.ini');
    if (forceReset || !fs.existsSync(iniPath)) {
        const defaultIni = [
            '[Print]',
            'Option=1',
            'AspectRatio=1',
            'Left=0.00',
            'Top=0.00',
            'Centered=1',
            'CenteredY=1',
            'AutoRotate=1',
            'Head=0',
            'Foot=0',
            'Unit=1',
            ''
        ].join('\r\n');
        fs.writeFileSync(iniPath, defaultIni, 'utf8');
        console.log(`✅ [PRINTER] Konfigurasi IrfanView (${size} Slot ${slot}) dibuat: ${iniPath}`);
    }
    return folderConfig;
}
// =======================================================
// 🎛️ 1-KLIK BUKA PRINTING PREFERENCES WINDOWS (TANPA PERLU BUKA SETTINGS)
// =======================================================
expressApp.post('/api/printer-preferences', (req, res) => {
    const { printerName } = req.body;
    if (!printerName || !printerName.trim()) {
        return res.status(400).json({ success: false, message: 'Pilih nama printer terlebih dahulu!' });
    }
    try {
        // Menggunakan spawn agar aman untuk nama printer berspasi / tanda kurung di semua Windows 10/11
        const child = spawn('rundll32.exe', ['printui.dll,PrintUIEntry', '/e', '/n', printerName.trim()], {
            detached: true,
            stdio: 'ignore'
        });
        child.unref();
        res.json({ success: true, message: `Jendela pengaturan kertas untuk "${printerName}" telah dibuka.` });
    } catch (err) {
        console.error('[PRINTER PREF ERROR]:', err.message);
        res.status(500).json({ success: false, message: 'Gagal membuka Printing Preferences.' });
    }
});

// =======================================================
// ➕ DUPLIKASI PROFIL PRINTER OTOMATIS (AUTO-ELEVATE UAC JIKA BUKAN ADMIN)
// =======================================================
expressApp.post('/api/duplicate-printer', (req, res) => {
    const { originalPrinterName, newPrinterName } = req.body;

    if (!originalPrinterName || !newPrinterName) {
        return res.status(400).json({ success: false, message: 'Nama printer asal dan nama baru wajib diisi.' });
    }

    const safeOrig = originalPrinterName.replace(/'/g, "''");
    const safeNew = newPrinterName.replace(/'/g, "''");

    // Cek dulu apakah profil dengan nama tersebut sudah ada
    const checkCmd = `powershell -NoProfile -Command "if (Get-Printer -Name '${safeNew}' -ErrorAction SilentlyContinue) { Write-Output 'EXISTS' }"`;
    exec(checkCmd, (chkErr, chkOut) => {
        if ((chkOut || '').trim() === 'EXISTS') {
            return res.json({ success: true, alreadyExists: true, printerName: newPrinterName, message: `Profil "${newPrinterName}" sudah tersedia dan langsung dipilih!` });
        }

        // Tulis skrip sementara di tempDir agar aman dari masalah escaping tanda kutip & bisa di-elevate (RunAs)
        const psFile = path.join(tempDir, `dup_printer_${Date.now()}.ps1`);
        const psContent = [
            `$ErrorActionPreference = 'Stop'`,
            `$p = Get-Printer -Name '${safeOrig}'`,
            `Add-Printer -Name '${safeNew}' -DriverName $p.DriverName -PortName $p.PortName`
        ].join('\r\n');
        fs.writeFileSync(psFile, psContent, 'utf8');

        const bersihkanFile = () => { try { if (fs.existsSync(psFile)) fs.unlinkSync(psFile); } catch (_) {} };

        // Percobaan 1: Jalankan langsung (berhasil jika sudah Run as Admin)
        exec(`powershell -NoProfile -ExecutionPolicy Bypass -File "${psFile}"`, (err1) => {
            if (!err1) {
                bersihkanFile();
                return res.json({ success: true, printerName: newPrinterName, message: `Profil "${newPrinterName}" berhasil dibuat!` });
            }

            // Percobaan 2: Jika ditolak karena bukan Admin, otomatis minta popup UAC (Yes/No) Windows!
            const elevateCmd = `powershell -NoProfile -Command "Start-Process powershell -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File \\"${psFile}\\"' -Verb RunAs -Wait"`;
            exec(elevateCmd, () => {
                // Verifikasi akhir apakah printer baru benar-benar sudah terdaftar di Windows
                exec(checkCmd, (vErr, vOut) => {
                    bersihkanFile();
                    if ((vOut || '').trim() === 'EXISTS') {
                        return res.json({ success: true, printerName: newPrinterName, message: `Profil "${newPrinterName}" berhasil dibuat!` });
                    }
                    return res.status(500).json({
                        success: false,
                        message: 'Pembuatan profil dibatalkan atau ditolak oleh Windows. Klik "Yes" pada jendela izin Administrator saat diminta.'
                    });
                });
            });
        });
    });
});

// =======================================================
// 🖨️ MESIN CETAK NATIVE WINDOWS (100% IKUT PRINTING PREFERENCES)
// =======================================================
const nativePrintScriptPath = path.join(userDataPath, 'native_print.ps1');

function ensureNativePrintScript() {
    const psCode = [
        'param(',
        '    [Parameter(Mandatory=$true)][string]$PrinterName,',
        '    [Parameter(Mandatory=$true)][string]$ImagePath',
        ')',
        'Add-Type -AssemblyName System.Drawing',
        '$bytes = [System.IO.File]::ReadAllBytes($ImagePath)',
        '$ms = New-Object System.IO.MemoryStream(,$bytes)',
        '$script:img = [System.Drawing.Image]::FromStream($ms)',
        '',
        '$doc = New-Object System.Drawing.Printing.PrintDocument',
        '$doc.PrinterSettings.PrinterName = $PrinterName',
        'if (-not $doc.PrinterSettings.IsValid) {',
        '    Write-Error "Printer tidak valid/tidak ditemukan: $PrinterName"',
        '    exit 1',
        '}',
        '$doc.DocumentName = [System.IO.Path]::GetFileName($ImagePath)',
        '$doc.OriginAtMargins = $false',
        '$doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0)',
        '$doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController',
        '',
        '$doc.add_PrintPage({',
        '    param($sender, $e)',
        '    $bounds = $e.PageBounds',
        '    if (($script:img.Width -gt $script:img.Height -and $bounds.Height -gt $bounds.Width) -or',
        '        ($script:img.Height -gt $script:img.Width -and $bounds.Width -gt $bounds.Height)) {',
        '        $script:img.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipNone)',
        '    }',
        '    $ratioX = $bounds.Width / $script:img.Width',
        '    $ratioY = $bounds.Height / $script:img.Height',
        '    $ratio = [Math]::Min($ratioX, $ratioY)',
        '    $drawW = [int][Math]::Round($script:img.Width * $ratio)',
        '    $drawH = [int][Math]::Round($script:img.Height * $ratio)',
        '    $drawX = $bounds.X + [int][Math]::Round(($bounds.Width - $drawW) / 2)',
        '    $drawY = $bounds.Y + [int][Math]::Round(($bounds.Height - $drawH) / 2)',
        '',
        '    $e.Graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
        '    $e.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality',
        '    $e.Graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality',
        '    $e.Graphics.DrawImage($script:img, $drawX, $drawY, $drawW, $drawH)',
        '    $e.HasMorePages = $false',
        '})',
        '',
        '$doc.Print()',
        '$doc.Dispose()',
        '$script:img.Dispose()',
        '$ms.Dispose()'
    ].join('\r\n');

    fs.writeFileSync(nativePrintScriptPath, psCode, 'utf8');
    return nativePrintScriptPath;
}

let memLastPrinter4R = null;
let memLastPrinterA4 = null;

function kirimLangsungKeSpooler(printerName, targetImagePath) {
    const scriptFile = ensureNativePrintScript();
    console.log(`🖨️ [NATIVE PRINT] Mengirim "${path.basename(targetImagePath)}" -> "${printerName}" (Ikut Printing Preferences)`);

    const child = spawn('powershell.exe', [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-File', scriptFile,
        '-PrinterName', printerName,
        '-ImagePath', targetImagePath
    ], { windowsHide: true });

    let errLog = '';
    child.stderr.on('data', (d) => { errLog += d.toString(); });
    child.on('close', (code) => {
        if (code !== 0) {
            console.error(`❌ [NATIVE PRINT ERROR - ${printerName}]:`, errLog.trim() || `Exit code ${code}`);
        }
    });
}

expressApp.post('/api/print', (req, res) => {
    let namaFileMentah = req.body.fileName || req.body.filename;
    const { mode, size, action } = req.body;
    if (!namaFileMentah) return res.status(400).json({ success: false });

    let relativePath = namaFileMentah;
    if (relativePath.startsWith('/uploads/')) relativePath = relativePath.replace('/uploads/', '');
    else if (relativePath.startsWith('\\uploads\\')) relativePath = relativePath.replace('\\uploads\\', '');

    const targetPath = path.join(uploadDir, relativePath);
    if (!fs.existsSync(targetPath)) {
        return res.status(404).json({ success: false, message: "File foto tidak ditemukan di disk!" });
    }

    let settings = safeReadJson(settingsPath, {});
    if (!settings.global) settings.global = {};

    const isA4 = (size === 'A4' || mode === 'newspaper');
    let printerTarget = "";
    let slotDipakai = 1;

    if (isA4) {
        const p1 = (settings.global.printerA4 || "").trim();
        const p2 = (settings.global.printerA4_2 || "").trim();
        const dualFlag = (settings.global.dualPrinterA4Enabled === true || settings.global.dualPrinterA4Enabled === "true");
        const isDualA4 = dualFlag && p1 !== "" && p2 !== "";

        if (isDualA4) {
            const lastIdx = memLastPrinterA4 || settings.global.lastUsedPrinterA4Index || 2;
            const nextIdx = (lastIdx === 1) ? 2 : 1;
            memLastPrinterA4 = nextIdx;
            slotDipakai = nextIdx;
            printerTarget = (nextIdx === 1) ? p1 : p2;
            settings.global.lastUsedPrinterA4Index = nextIdx;
            atomicWriteJson(settingsPath, settings);
        } else {
            printerTarget = p1;
            slotDipakai = 1;
        }
        console.log(`🖨️ [PRINT A4] Dual=${isDualA4 ? 'ON' : 'OFF'} | P1="${p1}" | P2="${p2}" -> Slot ${slotDipakai} ("${printerTarget}")`);
    } else {
        const p1 = (settings.global.printer4R || "").trim();
        const p2 = (settings.global.printer4R_2 || "").trim();
        const dualFlag = (settings.global.dualPrinterEnabled === true || settings.global.dualPrinterEnabled === "true");
        const isDual4R = dualFlag && p1 !== "" && p2 !== "";

        if (isDual4R) {
            const lastIdx = memLastPrinter4R || settings.global.lastUsedPrinterIndex || 2;
            const nextIdx = (lastIdx === 1) ? 2 : 1;
            memLastPrinter4R = nextIdx;
            slotDipakai = nextIdx;
            printerTarget = (nextIdx === 1) ? p1 : p2;
            settings.global.lastUsedPrinterIndex = nextIdx;
            atomicWriteJson(settingsPath, settings);
        } else {
            printerTarget = p1;
            slotDipakai = 1;
        }
        console.log(`🖨️ [PRINT 4R] Dual=${isDual4R ? 'ON' : 'OFF'} | P1="${p1}" | P2="${p2}" -> Slot ${slotDipakai} ("${printerTarget}")`);
    }

    if (!printerTarget && action !== 'open') {
        console.log("❌ Gagal Print: Klien belum memilih printer di Dashboard.");
        return res.status(400).json({ success: false, message: "Printer belum disetel di Dashboard!" });
    }

    if (action === 'open') {
        const irfanViewPath = path.join(__dirname, 'IrfanView', 'i_view64.exe').replace('app.asar', 'app.asar.unpacked');
        const folderConfig = ensureIrfanConfig(isA4 ? 'A4' : '4R', slotDipakai);
        exec(`"${irfanViewPath}" "${targetPath}" /ini="${folderConfig}"`);
    } else {
        kirimLangsungKeSpooler(printerTarget, targetPath);
    }

    res.json({ success: true, assignedPrinter: printerTarget, slot: slotDipakai });
});

expressApp.post('/api/test-print', async (req, res) => {
    try {
        const { printerName, size } = req.body;
        if (!printerName || !printerName.trim()) {
            return res.status(400).json({ success: false, message: 'Pilih nama printer terlebih dahulu!' });
        }

        const isA4 = (size === 'A4');
        const w = isA4 ? 1240 : 1200;
        const h = isA4 ? 1754 : 1800;
        const waktu = new Date().toLocaleString('id-ID');
        const safePrinterLabel = printerName.replace(/[<>&'"]/g, '');

        const svgTest = `
            <svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">
                <rect width="100%" height="100%" fill="#ffffff"/>
                <rect x="24" y="24" width="${w - 48}" height="${h - 48}" fill="none" stroke="#db7093" stroke-width="10" stroke-dasharray="24,14"/>
                <rect x="60" y="60" width="${w - 120}" height="${h - 120}" fill="#fdf8f9" stroke="#1e293b" stroke-width="4" rx="28"/>
                <text x="50%" y="36%" text-anchor="middle" font-family="Arial, sans-serif" font-size="68" font-weight="bold" fill="#1e293b">LACASABOOTH</text>
                <text x="50%" y="44%" text-anchor="middle" font-family="Arial, sans-serif" font-size="46" font-weight="bold" fill="#db7093">TEST PRINT ${isA4 ? 'A4 (NEWSPAPER)' : '4R (COLLAGE)'}</text>
                <text x="50%" y="54%" text-anchor="middle" font-family="Arial, sans-serif" font-size="32" fill="#334155">Printer: ${safePrinterLabel}</text>
                <text x="50%" y="60%" text-anchor="middle" font-family="Arial, sans-serif" font-size="28" fill="#64748b">${waktu}</text>
                <text x="50%" y="72%" text-anchor="middle" font-family="Arial, sans-serif" font-size="26" fill="#0f766e">Jika garis putus-putus pink terlihat rapi di semua sisi,</text>
                <text x="50%" y="76%" text-anchor="middle" font-family="Arial, sans-serif" font-size="26" fill="#0f766e">berarti ukuran kertas &amp; borderless sudah 100% PAS!</text>
            </svg>
        `;

        const testImgPath = path.join(tempDir, `test_print_${isA4 ? 'A4' : '4R'}.jpg`);
        await sharp(Buffer.from(svgTest)).jpeg({ quality: 92 }).toFile(testImgPath);

        kirimLangsungKeSpooler(printerName.trim(), testImgPath);

        res.json({ success: true, message: `✅ Halaman Tes Cetak (${isA4 ? 'A4' : '4R'}) dikirim ke "${printerName}"!` });
    } catch (err) {
        console.error('[TEST PRINT ERROR]:', err.message);
        res.status(500).json({ success: false, message: 'Gagal membuat halaman tes cetak: ' + err.message });
    }
});

// Endpoint opsional jika suatu saat ingin reset/buka manual IrfanView
expressApp.post('/api/setup-printer', (req, res) => {
    const { size } = req.body;
    const isA4 = (size === 'A4');
    const folderConfig = ensureIrfanConfig(isA4 ? 'A4' : '4R');
    const irfanPath = path.join(__dirname, 'IrfanView', 'i_view64.exe').replace('app.asar', 'app.asar.unpacked');

    let dummyImage = "";
    if (fs.existsSync(frameDir)) {
        const files = fs.readdirSync(frameDir).filter(f => f.endsWith('.png') || f.endsWith('.jpg'));
        if (files.length > 0) dummyImage = path.join(frameDir, files[0]);
    }

    const perintah = dummyImage
        ? `"${irfanPath}" "${dummyImage}" /ini="${folderConfig}"`
        : `"${irfanPath}" /ini="${folderConfig}"`;

    exec(perintah, (error) => {
        if (error) console.error("Gagal membuka Setup Printer:", error.message);
    });

    res.json({ success: true, message: "Jendela IrfanView terbuka di layar." });
});

expressApp.get('/api/gallery', (req, res) => {
    try {
        let allFiles = [];
        const sessionLinksMap = safeReadJson(sessionLinksPath, {});
        const localBase = `http://${getLocalIP()}:3000`;
        const allowedExt = ['.jpg', '.jpeg', '.png', '.gif'];

        const buildItem = (relName, fullPath, sessionId, statObj) => {
            const lower = path.basename(relName).toLowerCase();
            const isRaw = lower.endsWith('_mentah.jpg') || lower.endsWith('_mentah.jpeg');
            const isGif = lower.endsWith('.gif');
            const savedDrive = sessionLinksMap[sessionId]?.driveLink || '';
            const hasDriveLink = Boolean(savedDrive && savedDrive.startsWith('https://drive.google.com'));

            return {
                name: relName,
                fileNameOnly: path.basename(relName),
                sessionId,
                url: `/uploads/${relName}`,
                localUrl: `${localBase}/uploads/${relName}`,
                driveLink: hasDriveLink ? savedDrive : '',
                hasDriveLink,
                isRaw,
                isGif,
                isFinal: !isRaw && !isGif,
                mtime: statObj.mtime.getTime()
            };
        };

        const rootFiles = fs.readdirSync(uploadDir);
        rootFiles.forEach(item => {
            const itemPath = path.join(uploadDir, item);
            const stat = fs.statSync(itemPath);

            if (stat.isDirectory()) {
                const subFiles = fs.readdirSync(itemPath);
                subFiles.forEach(subItem => {
                    const ext = path.extname(subItem).toLowerCase();
                    if (allowedExt.includes(ext)) {
                        const subPath = path.join(itemPath, subItem);
                        const subStat = fs.statSync(subPath);
                        if (subStat.size > 1024) {
                            allFiles.push(buildItem(`${item}/${subItem}`, subPath, item, subStat));
                        }
                    }
                });
            } else {
                const ext = path.extname(item).toLowerCase();
                if (allowedExt.includes(ext) && stat.size > 1024) {
                    allFiles.push(buildItem(item, itemPath, 'ROOT', stat));
                }
            }
        });

        allFiles.sort((a, b) => b.mtime - a.mtime);
        res.json({ success: true, files: allFiles });
    } catch (err) {
        res.json({ success: false, message: err.message, files: [] });
    }
});

// 1. Buat 1 Folder Google Drive Bersama saat lebih dari 1 foto ditandai di Galeri
expressApp.post('/api/gallery/create-drive-batch', async (req, res) => {
    try {
        const { count = 1, previewUrl = '' } = req.body || {};
        if (typeof uploadToDrive !== 'function') {
            return res.status(500).json({ success: false, message: 'Modul Google Drive belum siap.' });
        }

        const settings = safeReadJson(settingsPath, {});
        const g = settings.global || {};
        const isMixedMode = (g.driveFolderMode === 'single_mixed');
        const parentId = (g.driveParentFolderId || '').trim();
        const mixedId = (g.driveMixedFolderId || '').trim();
        const targetRootId = (isMixedMode ? (mixedId || parentId) : (parentId || mixedId)).trim();

        if (!targetRootId) {
            return res.status(400).json({ success: false, message: 'ID Folder Google Drive belum disetel di Dashboard.' });
        }

        const now = new Date();
        const namaBulan = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
        const tgl = `${String(now.getDate()).padStart(2, '0')}${namaBulan[now.getMonth()]}`;
        const jam = `${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;
        const detik = String(now.getSeconds()).padStart(2, '0');
        const folderName = `Galeri_Pilihan_${tgl}_${jam}_${detik}`;
        const batchId = `BATCH-${Date.now()}`;

        const folder = await buatSubfolderSesiDrive(folderName, targetRootId);
        if (!folder || !folder.id) {
            return res.status(500).json({ success: false, message: 'Gagal membuat folder Google Drive. Pastikan akun Google sudah tertaut.' });
        }

        const label = `Galeri Pilihan (${count} Foto) • ${tgl} ${jam.replace('-', ':')}`;
        simpanLinkSesi(batchId, folder.link, previewUrl, {
            label,
            photoCount: count,
            type: 'batch'
        });

        res.json({
            success: true,
            batchId,
            folderId: folder.id,
            folderName,
            label,
            driveLink: folder.link
        });
    } catch (err) {
        console.error('❌ [CREATE DRIVE BATCH]:', err.message);
        res.status(500).json({ success: false, message: err.message || 'Gagal membuat folder Google Drive.' });
    }
});

// 2. Upload foto satuan ATAU masukkan ke folder bersama (customFolderId)
expressApp.post('/api/gallery/upload-drive', async (req, res) => {
    try {
        const { fileName, customFolderId, customDriveLink, orderIndex } = req.body;
        if (!fileName) return res.status(400).json({ success: false, message: 'Nama file kosong.' });
        if (typeof uploadToDrive !== 'function') {
            return res.status(500).json({ success: false, message: 'Modul Google Drive belum siap.' });
        }

        let relativePath = fileName.replace(/^[/\\]?uploads[/\\]/, '');
        const targetPath = path.join(uploadDir, relativePath);
        if (!fs.existsSync(targetPath)) {
            return res.status(404).json({ success: false, message: 'File foto tidak ditemukan di disk.' });
        }

        const settings = safeReadJson(settingsPath, {});
        const g = settings.global || {};
        const isMixedMode = (g.driveFolderMode === 'single_mixed');
        const parentId = (g.driveParentFolderId || '').trim();
        const mixedId = (g.driveMixedFolderId || '').trim();
        const targetRootId = (isMixedMode ? (mixedId || parentId) : (parentId || mixedId)).trim();

        if (!customFolderId && !targetRootId) {
            return res.status(400).json({ success: false, message: 'ID Folder Google Drive belum disetel di Dashboard.' });
        }

        const sessionId = relativePath.includes('/') ? relativePath.split('/')[0] : 'Galeri_' + Date.now();

        if (customFolderId) {
            const batchTmpDir = path.join(tempDir, `batch_${customFolderId}`);
            if (!fs.existsSync(batchTmpDir)) fs.mkdirSync(batchTmpDir, { recursive: true });
            const ext = path.extname(targetPath) || '.jpg';
            const prefixNum = orderIndex ? String(orderIndex).padStart(2, '0') + '_' : '';
            const cleanBatchFile = path.join(batchTmpDir, `${prefixNum}${path.basename(targetPath, ext)}${ext}`);

            let uploadedUrl = null;
            try {
                fs.copyFileSync(targetPath, cleanBatchFile);
                uploadedUrl = await uploadToDrive(cleanBatchFile, null, customFolderId);
            } finally {
                if (fs.existsSync(cleanBatchFile)) try { fs.unlinkSync(cleanBatchFile); } catch (_) {}
                try {
                    if (fs.existsSync(batchTmpDir) && fs.readdirSync(batchTmpDir).length === 0) {
                        fs.rmdirSync(batchTmpDir);
                    }
                } catch (_) {}
            }

            const finalBatchLink = customDriveLink || uploadedUrl;
            const existingMap = safeReadJson(sessionLinksPath, {});
            if (!existingMap[sessionId]?.driveLink && finalBatchLink) {
                simpanLinkSesi(sessionId, finalBatchLink, `/uploads/${relativePath}`);
            }
            return res.json({ success: true, driveLink: finalBatchLink });
        }

        const folderArg = isMixedMode ? null : `Galeri_${sessionId}`;
        const uploadedUrl = await uploadToDrive(targetPath, folderArg, targetRootId);

        if (!uploadedUrl) {
            return res.status(500).json({ success: false, message: 'Gagal mendapatkan link dari Google Drive.' });
        }

        simpanLinkSesi(sessionId, uploadedUrl, `/uploads/${relativePath}`);
        res.json({ success: true, driveLink: uploadedUrl });
    } catch (err) {
        console.error('❌ [GALLERY UPLOAD DRIVE]:', err.message);
        res.status(500).json({ success: false, message: err.message || 'Gagal upload ke Google Drive.' });
    }
});

// 3. Ambil seluruh riwayat QR Drive dari semua sesi & bulk upload
expressApp.get('/api/qr-history', (req, res) => {
    try {
        const map = safeReadJson(sessionLinksPath, {});
        const items = Object.entries(map)
            .map(([key, val]) => ({
                id: key,
                sessionId: val.sessionId || key,
                label: val.label || key,
                driveLink: val.driveLink || '',
                fileUrl: val.fileUrl || '',
                photoCount: val.photoCount || 1,
                type: val.type || (key.startsWith('BATCH-') ? 'batch' : 'session'),
                updatedAt: val.updatedAt || 0
            }))
            .filter(it => it.driveLink && it.driveLink.startsWith('https://'))
            .sort((a, b) => b.updatedAt - a.updatedAt);

        let sizeKb = 0;
        if (fs.existsSync(sessionLinksPath)) {
            sizeKb = Math.round((fs.statSync(sessionLinksPath).size / 1024) * 10) / 10;
        }

        res.json({ success: true, total: items.length, sizeKb, items });
    } catch (err) {
        res.json({ success: false, total: 0, sizeKb: 0, items: [], message: err.message });
    }
});

// 4. Hapus 1 entri riwayat QR Drive
expressApp.delete('/api/qr-history/:id', (req, res) => {
    try {
        const targetId = decodeURIComponent(req.params.id || '');
        const map = safeReadJson(sessionLinksPath, {});
        if (map[targetId]) {
            delete map[targetId];
            atomicWriteJson(sessionLinksPath, map);
        }
        if (typeof io !== 'undefined') io.emit('qr-history-updated');
        
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 5. Bersihkan seluruh riwayat QR Drive agar penyimpanan tetap ringan
expressApp.post('/api/qr-history/clear', (req, res) => {
    try {
        atomicWriteJson(sessionLinksPath, {});
        if (req.body?.clearLastSession !== false && fs.existsSync(lastSessionPath)) {
            try { fs.unlinkSync(lastSessionPath); } catch (_) {}
        }
        if (typeof io !== 'undefined') io.emit('qr-history-updated');
        res.json({ success: true, message: 'Semua riwayat QR Drive berhasil dibersihkan!' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});
// =========================================================================
// 🖥️ LAYAR MONITOR KEDUA: LIVE 4 QR SESI TERAKHIR (REAL-TIME DISPLAY)
// =========================================================================
let qrDisplayWindow = null;

function bukaJendelaQrDisplay() {
    try {
        const electronMod = require('electron');
        const WinClass = electronMod.BrowserWindow;
        const screenMod = electronMod.screen;
        if (!WinClass || !screenMod) return false;

        if (qrDisplayWindow && !qrDisplayWindow.isDestroyed()) {
            if (qrDisplayWindow.isMinimized()) qrDisplayWindow.restore();
            qrDisplayWindow.focus();
            return true;
        }

        const displays = screenMod.getAllDisplays();
        const primary = screenMod.getPrimaryDisplay();
        const externalDisplay = displays.find(d => d.id !== primary.id);
        const hasSecond = Boolean(externalDisplay);

        const winOpts = {
            title: 'Lacasabooth - Layar QR Sesi Terakhir',
            width: hasSecond ? externalDisplay.bounds.width : 1140,
            height: hasSecond ? externalDisplay.bounds.height : 680,
            x: hasSecond ? externalDisplay.bounds.x : undefined,
            y: hasSecond ? externalDisplay.bounds.y : undefined,
            frame: false,
            autoHideMenuBar: true,
            backgroundColor: '#fdfbf7',
            show: false,
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true
            }
        };

        qrDisplayWindow = new WinClass(winOpts);
        qrDisplayWindow.loadURL('http://localhost:3000/qr-display.html');

        qrDisplayWindow.once('ready-to-show', () => {
            if (!qrDisplayWindow || qrDisplayWindow.isDestroyed()) return;
            if (hasSecond) {
                qrDisplayWindow.setBounds(externalDisplay.bounds);
                qrDisplayWindow.setFullScreen(true);
            }
            qrDisplayWindow.show();
        });

        qrDisplayWindow.on('closed', () => {
            qrDisplayWindow = null;
            if (typeof io !== 'undefined') {
                io.emit('qr-monitor-status', { open: false });
            }
        });

        if (typeof io !== 'undefined') {
            io.emit('qr-monitor-status', { open: true, hasSecondMonitor: hasSecond });
        }
        return true;
    } catch (err) {
        console.error('❌ [QR MONITOR ERROR]:', err.message);
        return false;
    }
}

function tutupJendelaQrDisplay() {
    if (qrDisplayWindow && !qrDisplayWindow.isDestroyed()) {
        qrDisplayWindow.close();
    }
    qrDisplayWindow = null;
}

// Ambil 4 QR terbaru beserta gambar QR siap tampil (100% jalan tanpa CDN)
expressApp.get('/api/qr-display-latest', async (req, res) => {
    try {
        const map = safeReadJson(sessionLinksPath, {});
        const settings = safeReadJson(settingsPath, {});
        const theme = settings.global?.theme || 'theme-pop-art';

        const top4 = Object.entries(map)
            .map(([key, val]) => ({
                id: key,
                sessionId: val.sessionId || key,
                label: val.label || key,
                driveLink: val.driveLink || '',
                fileUrl: val.fileUrl || '',
                photoCount: val.photoCount || 1,
                type: val.type || (key.startsWith('BATCH-') ? 'batch' : 'session'),
                updatedAt: val.updatedAt || 0
            }))
            .filter(it => it.driveLink && it.driveLink.startsWith('https://'))
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, 4);

        const itemsWithQr = await Promise.all(top4.map(async (it) => {
            let qrDataUrl = '';
            try {
                qrDataUrl = await waQrGenerator.toDataURL(it.driveLink, {
                    width: 320,
                    margin: 1,
                    errorCorrectionLevel: 'M',
                    color: { dark: '#0f172a', light: '#ffffff' }
                });
            } catch (_) {}
            return { ...it, qrDataUrl };
        }));

        res.json({ success: true, theme, items: itemsWithQr });
    } catch (err) {
        res.json({ success: false, theme: 'theme-pop-art', items: [], message: err.message });
    }
});

// Cek status jendela & jumlah monitor terdeteksi
expressApp.get('/api/qr-monitor/status', (req, res) => {
    let monitorCount = 1;
    try {
        monitorCount = require('electron').screen.getAllDisplays().length;
    } catch (_) {}
    const isOpen = Boolean(qrDisplayWindow && !qrDisplayWindow.isDestroyed());
    res.json({ success: true, open: isOpen, monitorCount, hasSecondMonitor: monitorCount > 1 });
});

// Buka atau tutup jendela Monitor Kedua
expressApp.post('/api/qr-monitor/toggle', (req, res) => {
    const wantOpen = req.body?.enabled === true;
    if (wantOpen) bukaJendelaQrDisplay();
    else tutupJendelaQrDisplay();

    let monitorCount = 1;
    try {
        monitorCount = require('electron').screen.getAllDisplays().length;
    } catch (_) {}
    const isOpen = Boolean(qrDisplayWindow && !qrDisplayWindow.isDestroyed());
    res.json({ success: true, open: isOpen, monitorCount, hasSecondMonitor: monitorCount > 1 });
});

// Toggle Layar Penuh di jendela QR
expressApp.post('/api/qr-monitor/fullscreen', (req, res) => {
    if (qrDisplayWindow && !qrDisplayWindow.isDestroyed()) {
        const nextFs = !qrDisplayWindow.isFullScreen();
        qrDisplayWindow.setFullScreen(nextFs);
        return res.json({ success: true, fullscreen: nextFs });
    }
    res.json({ success: false });
});

// Pindahkan jendela QR ke monitor berikutnya (jika ada 2+ monitor)
expressApp.post('/api/qr-monitor/switch-screen', (req, res) => {
    try {
        if (!qrDisplayWindow || qrDisplayWindow.isDestroyed()) {
            return res.json({ success: false, message: 'Jendela QR belum aktif.' });
        }
        const screenMod = require('electron').screen;
        const displays = screenMod.getAllDisplays();
        if (displays.length < 2) {
            return res.json({ success: false, message: 'Hanya terdeteksi 1 monitor saat ini.' });
        }

        const currentDisp = screenMod.getDisplayMatching(qrDisplayWindow.getBounds());
        const currIdx = displays.findIndex(d => d.id === currentDisp.id);
        const nextDisp = displays[(currIdx + 1) % displays.length];

        const wasFs = qrDisplayWindow.isFullScreen();
        if (wasFs) qrDisplayWindow.setFullScreen(false);
        qrDisplayWindow.setBounds(nextDisp.bounds);
        if (wasFs) setTimeout(() => {
            if (qrDisplayWindow && !qrDisplayWindow.isDestroyed()) qrDisplayWindow.setFullScreen(true);
        }, 120);

        res.json({ success: true, movedTo: nextDisp.id });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});
// =======================================================
// [BARU] ENDPOINT EXPORT KE FOLDER PICTURES (PC/LAPTOP)
// =======================================================
expressApp.post('/api/export-pictures', (req, res) => {
    try {
        const { files } = req.body;
        if (!files || files.length === 0) {
            return res.status(400).json({ success: false, message: "Tidak ada file yang dipilih." });
        }

        // Gunakan modul 'os' bawaan Node.js untuk mencari direktori User saat ini
        // OS.homedir() biasanya mengarah ke C:\Users\NamaUser
        const picturesFolder = path.join(os.homedir(), 'Pictures', 'Lacasabooth_Export');
        
        // Buat foldernya jika belum pernah dibuat
        if (!fs.existsSync(picturesFolder)) {
            fs.mkdirSync(picturesFolder, { recursive: true });
        }

        // Eksekusi Salin File (Copy)
        let copiedCount = 0;
        files.forEach(file => {
            let relativePath = file;
            if (relativePath.startsWith('/uploads/')) relativePath = relativePath.replace('/uploads/', '');
            else if (relativePath.startsWith('\\uploads\\')) relativePath = relativePath.replace('\\uploads\\', '');
            
            const sourcePath = path.join(uploadDir, relativePath);
            const fileNameOnly = path.basename(relativePath);
            const destPath = path.join(picturesFolder, fileNameOnly);
            
            if (fs.existsSync(sourcePath)) {
                fs.copyFileSync(sourcePath, destPath);
                copiedCount++;
            }
        });

        // [BONUS UX] Buka Windows Explorer otomatis agar klien langsung melihat file-nya
        exec(`explorer "${picturesFolder}"`);

        res.json({ success: true, message: `Berhasil menyalin ${copiedCount} foto.` });
    } catch (err) {
        console.error("Error export ke Pictures:", err);
        res.status(500).json({ success: false, message: "Gagal menyalin file. Pastikan sistem mengizinkan akses folder." });
    }
});
expressApp.post('/api/delete-photos', (req, res) => {
    try {
        if (req.body.files && req.body.files.length > 0) {
            req.body.files.forEach(file => {
                const filePath = path.join(uploadDir, file);
                if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
            });
        }
        res.json({ success: true });
    } catch (err) { res.status(500).json({ success: false }); }
});


// =======================================================
// 11. ☁️ CLOUD SYNC & WHATSAPP
// =======================================================
expressApp.post('/api/send-wa', async (req, res) => {
    let { nomorWa, linkFoto } = req.body;
    if (!nomorWa || !linkFoto) {
        return res.status(400).json({ success: false, message: 'Nomor WA atau link kosong!' });
    }

    // Normalisasi nomor HP Indonesia dengan ketat (hilangkan simbol, perbaiki 0 / +62 / 620)
    let nomorFormat = String(nomorWa).trim().replace(/\D/g, '');
    if (nomorFormat.startsWith('00')) nomorFormat = nomorFormat.slice(2);
    if (nomorFormat.startsWith('0')) nomorFormat = '62' + nomorFormat.slice(1);
    else if (nomorFormat.startsWith('8')) nomorFormat = '62' + nomorFormat;
    if (nomorFormat.startsWith('620')) nomorFormat = '62' + nomorFormat.slice(3);

    if (nomorFormat.length < 10 || nomorFormat.length > 15) {
        return res.status(400).json({ success: false, message: 'Format nomor WhatsApp tidak valid!' });
    }

    try {
        if (!waClient || waBotStatus !== 'READY') {
            if (waBotStatus === 'AUTHENTICATED' || waBotStatus === 'STARTING') {
                return res.status(503).json({ success: false, message: 'Bot WA sedang menghubungkan. Tunggu beberapa detik lalu klik Kirim lagi.' });
            }
            return res.status(500).json({ success: false, message: 'Bot WA belum terhubung. Silakan scan QR di Dashboard.' });
        }

        const cleanJid = (j) => {
            if (!j || typeof j !== 'string') return '';
            const [userPart, domainPart] = j.split('@');
            if (!userPart || !domainPart) return '';
            return `${userPart.split(':')[0]}@${domainPart}`;
        };

        const pnJid = `${nomorFormat}@s.whatsapp.net`;
        const jidCandidates = [];

        // Cek pendaftaran nomor memakai digit bersih (bukan @s.whatsapp.net)
        try {
            const lookupRes = await Promise.race([
                waClient.onWhatsApp(nomorFormat),
                new Promise((_, reject) => setTimeout(() => reject(new Error('Lookup timeout')), 8000))
            ]);
            const check = Array.isArray(lookupRes) ? lookupRes[0] : null;
            if (check && check.exists === false) {
                return res.status(400).json({ success: false, message: 'Nomor tidak terdaftar di WhatsApp!' });
            }
            if (check?.jid) jidCandidates.push(cleanJid(check.jid));
            if (check?.lid) jidCandidates.push(cleanJid(check.lid));
        } catch (lookupErr) {
            console.warn("⚠️ [WA] Lewati lookup onWhatsApp:", lookupErr.message);
        }

        jidCandidates.push(pnJid);
        const uniqueJids = [...new Set(jidCandidates.filter(Boolean))];

        let customPesan = "Halo dari Lacasaphoto! 📸\n\nTerima kasih sudah berfoto ria bersama kami. Berikut link foto kamu:\n\n🔗 {link}";
        try {
            if (fs.existsSync(settingsPath)) {
                const settings = safeReadJson(settingsPath, {});
                if (settings.waMessage) customPesan = settings.waMessage;
            }
        } catch (_) {}

        const pesanAkhir = customPesan.replace('{link}', linkFoto);

        const kirimKeJid = (jidTarget) => Promise.race([
            waClient.sendMessage(jidTarget, { text: pesanAkhir, linkPreview: null }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout koneksi WhatsApp')), 12000))
        ]);

        let lastErr = null;
        let sentJid = null;

        for (const jidTarget of uniqueJids) {
            try {
                await kirimKeJid(jidTarget);
                sentJid = jidTarget;
                break;
            } catch (errTry) {
                lastErr = errTry;
                console.warn(`⚠️ [WA] Gagal kirim ke ${jidTarget}:`, errTry.message);
                await new Promise(r => setTimeout(r, 800));
            }
        }

        if (!sentJid) throw lastErr || new Error('Gagal mengirim pesan WhatsApp.');

        console.log(`✅ [WA BAILEYS] Pesan terkirim ke ${sentJid}`);
        return res.json({ success: true, message: 'Pesan WhatsApp berhasil dikirim!' });
    } catch (error) {
        const detail = error?.data ? ` (${JSON.stringify(error.data)})` : '';
        console.error("❌ Error Kirim WA:", error?.stack || error?.message || error);
        tulisLogCrash('WA_SEND_ERROR', `${error?.message || error}${detail}`);
        res.status(500).json({ success: false, message: `Sistem WA: ${error.message}` });
    }
});
// =======================================================
// 📷 DETEKTOR USB MULTI-MERK (CANON, SONY, FUJIFILM, NIKON)
// =======================================================
let externalCameraConnected = false;
let detectedCameraModelName = "";

function cekKameraUsbUniversal(engineTarget = 'canon') {
    return new Promise((resolve) => {
        if (engineTarget === 'canon' && activeCamera !== null) {
            detectedCameraModelName = "Canon EOS (EDSDK)";
            return resolve(true);
        }
        if (engineTarget === 'webcam') {
            detectedCameraModelName = "UVC Webcam / Capture Card";
            return resolve(true);
        }

        // Cek perangkat USB Kamera yang tertancap di Windows via PnP (Sony, Fujifilm, Nikon, atau Canon 1200D)
        const psCheck = `Get-PnpDevice -PresentOnly | Where-Object { $_.Class -match 'Image|Camera|WPD|USB' -and $_.FriendlyName -match 'Canon|Sony|Fuji|Nikon|ILCE|DSC|X-T|X-S|X-A|EOS' } | Select-Object -ExpandProperty FriendlyName`;
        exec(`powershell -NoProfile -Command "${psCheck}"`, (err, stdout) => {
            if (!err && stdout && stdout.trim().length > 0) {
                const lines = stdout.split('\n').map(s => s.trim()).filter(Boolean);
                detectedCameraModelName = lines[0];
                externalCameraConnected = true;
                resolve(true);
            } else {
                externalCameraConnected = false;
                detectedCameraModelName = "";
                resolve(false);
            }
        });
    });
}
// =======================================================
// 🚨 DETEKTOR KETIDAKSESUAIAN KAMERA EKSTERNAL (REAL-TIME)
// =======================================================
let latestCameraMismatch = { mismatch: false };
let isMismatchScanBusy = false;

function deteksiKameraEksternalUsb() {
    return new Promise((resolve) => {
        // Jika EDSDK Canon sudah terhubung aktif, langsung kenali sebagai Canon
        if (typeof activeCamera !== 'undefined' && activeCamera !== null) {
            return resolve({ detected: true, brand: 'canon', model: 'Canon EOS (USB)' });
        }

        const psCheck = `Get-PnpDevice -PresentOnly | Where-Object { $_.Class -match 'Image|Camera|WPD|USB' -and $_.FriendlyName -match 'Canon|EOS|Sony|ILCE|DSC-|ZV-|Fuji|X-T|X-S|X-A|X-H|X-E|Nikon|Lumix|Panasonic' } | Select-Object -ExpandProperty FriendlyName`;
        exec(`powershell -NoProfile -Command "${psCheck}"`, { timeout: 5000 }, (err, stdout) => {
            if (err || !stdout || !stdout.trim()) {
                return resolve({ detected: false, brand: null, model: '' });
            }
            const lines = stdout.split('\n').map(s => s.trim()).filter(Boolean);
            const model = lines[0];
            const low = model.toLowerCase();

            let brand = null;
            if (/canon|eos/i.test(low)) brand = 'canon';
            else if (/sony|ilce|dsc-|zv-/i.test(low)) brand = 'sony';
            else if (/nikon/i.test(low)) brand = 'nikon';
            else if (/fuji|x-t|x-s|x-a|x-h|x-e/i.test(low)) brand = 'fujifilm';
            else if (/lumix|panasonic/i.test(low)) brand = 'lumix';

            resolve({ detected: Boolean(brand), brand, model });
        });
    });
}

async function cekKetidaksesuaianKamera() {
    // Jangan ganggu USB jika Live View Canon atau shutter Sony/Nikon sedang berjalan
    if (isMismatchScanBusy || lvInterval !== null || (typeof isDccBusy !== 'undefined' && isDccBusy)) {
        return latestCameraMismatch;
    }
    isMismatchScanBusy = true;
    try {
        const cfg = safeReadJson(settingsPath, {});
        const g = cfg.global || {};
        const eng1 = (g.cameraEngine || 'canon').toLowerCase();
        const eng2 = (g.cameraEngine2 || '').toLowerCase();
        const isDual = g.dualCameraEnabled === true;

        const det = await deteksiKameraEksternalUsb();
        let mismatch = false;

        if (det.detected && det.brand) {
            const cocokEng1 = (eng1 === det.brand);
            const cocokEng2 = isDual && (eng2 === det.brand);
            if (!cocokEng1 && !cocokEng2) {
                mismatch = true;
            }
        }

        const newState = mismatch
            ? {
                mismatch: true,
                detectedBrand: det.brand,
                detectedModel: det.model,
                currentEngine: eng1
            }
            : { mismatch: false };

        const berubah = JSON.stringify(newState) !== JSON.stringify(latestCameraMismatch);
        latestCameraMismatch = newState;

        if (berubah) {
            io.emit('camera-mismatch', newState);
        }
    } catch (e) {}
    isMismatchScanBusy = false;
    return latestCameraMismatch;
}

setTimeout(cekKetidaksesuaianKamera, 3000);
setInterval(() => {
    if (!activeEvent) cekKetidaksesuaianKamera();
}, 25000);
// =======================================================
// 11.5 📊 API STATUS DASHBOARD & ANALITIK (SUPPORT MULTI-MERK)
// =======================================================
expressApp.get('/api/sys-status', async (req, res) => {
    try {
        const cfg = safeReadJson(settingsPath, {});
        const currentEngine = (cfg?.global?.cameraEngine || 'canon').toLowerCase();
        let isCamConnected = false;

        if (currentEngine === 'canon') {
            isCamConnected = (typeof activeCamera !== 'undefined' && activeCamera !== null) || canonUsingDccFallback;
            if (!isCamConnected) isCamConnected = await cekKameraUsbUniversal('canon');
        } else if (currentEngine === 'sony' || currentEngine === 'nikon') {
            isCamConnected = dccCameraConnected || await cekKameraUsbUniversal(currentEngine);
        } else {
            isCamConnected = await cekKameraUsbUniversal(currentEngine);
        }

        const nowParts = getLocalDateParts();
     const ledger = readAnalyticsLedger();
     let sessionsToday = 0;
     let revenueToday = 0;
     let history = {};

     ledger.forEach(r => {
         const amt = parseInt(r.amount) || 0;
         if (r.dateKey === nowParts.dateKey) {
             revenueToday += amt;
             if (r.type === 'session') sessionsToday++;
         }
         if (r.type === 'session' && r.dateKey) {
             history[r.dateKey] = (history[r.dateKey] || 0) + 1;
         }
     });

        res.json({
            revenueToday,
            cameraConnected: isCamConnected,
            cameraModel: detectedCameraModelName || currentEngine.toUpperCase(),
            cameraMismatch: latestCameraMismatch,
            totalSessionsToday: sessionsToday,
            history: history
        });
    } catch (e) {
        console.error("Error Sys-Status:", e.message);
        res.json({ cameraConnected: false, totalSessionsToday: 0, history: {} });
    }
});

// =======================================================
// 11.6 📷 API DETEKSI ULANG KAMERA (CANON, SONY, FUJIFILM, NIKON, WEBCAM)
// =======================================================
expressApp.get('/api/rescan-camera', async (req, res) => {
    try {
        const cfg = safeReadJson(settingsPath, {});
        const currentEngine = (cfg?.global?.cameraEngine || 'canon').toLowerCase();
        console.log(`[SISTEM] Meminta deteksi ulang kamera (Mode: ${currentEngine.toUpperCase()})...`);

        const isDual = cfg?.global?.dualCameraEnabled === true;
        const eng2 = (cfg?.global?.cameraEngine2 || '').toLowerCase();
        const usesCanon = (currentEngine === 'canon') || (isDual && eng2 === 'canon');

        if (usesCanon) {
            canonUsingDccFallback = false;
            await matikanDccDaemon();
            hubungkanKamera(true);

            setTimeout(async () => {
                if (activeCamera !== null) {
                    const activeCount = canonCameraRefs.filter(Boolean).length;
                    if (activeCount >= 2) {
                        const c1 = canonCameraMeta[0];
                        const c2 = canonCameraMeta[1];
                        res.json({
                            success: true,
                            canonCount: activeCount,
                            message: `✅ Terhubung 2 Kamera Canon sekaligus!\n• Kamera 1: ${c1?.model || 'Canon'} (SN: ${c1?.serial || '-'})\n• Kamera 2: ${c2?.model || 'Canon'} (SN: ${c2?.serial || '-'})`
                        });
                    } else {
                        const c1 = canonCameraMeta[0] || canonCameraMeta[1];
                        const extraNote = (isDual && currentEngine === 'canon' && eng2 === 'canon')
                            ? `\n⚠️ Mode Dual Canon aktif, tapi baru 1 unit terbaca. Pastikan kamera ke-2 menyala & kabel USB tercolok.`
                            : '';
                        res.json({
                            success: true,
                            canonCount: activeCount,
                            message: `✅ Berhasil! ${c1?.model || detectedCameraModelName || 'Kamera Canon EOS'} (SN: ${c1?.serial || '-'}) terhubung.${extraNote}`
                        });
                    }
                    return;
                }

                // Jika EDSDK gagal tetapi Windows melihat perangkat USB Canon -> coba Auto-Fallback via digiCamControl (32-bit/PTP)!
                const usbDetected = await cekKameraUsbUniversal('canon');
                if (usbDetected && fs.existsSync(dccGuiPath)) {
                    const ready = await pastikanDccDaemonAktif();
                    if (ready) {
                        const listRes = await jalankanDccRemote('/c list cameras', 8000);
                        const cleanOut = listRes.clean;
                        const lowOut = listRes.raw.toLowerCase();
                        const foundDcc = listRes.ok && cleanOut && cleanOut !== '[]' && cleanOut.length >= 3
                            && !lowOut.includes('no camera') && !lowOut.includes('no connected device') && !lowOut.includes('error');

                        if (foundDcc) {
                            canonUsingDccFallback = true;
                            dccCameraConnected = true;
                            res.json({
                                success: true,
                                message: `✅ ${detectedCameraModelName || 'Kamera Canon'} terhubung via Mode Kompatibilitas Universal (Legacy/PTP)!`
                            });
                            return;
                        }
                    }
                    res.json({
                        success: false,
                        message: `⚠️ Windows mendeteksi "${detectedCameraModelName}", namun EDSDK ditolak.\nDetail: ${lastCanonDiagMsg || 'Port USB dikunci aplikasi lain'}\n\nPastikan EOS Webcam Utility sudah di-uninstall & coba ganti kabel USB.`
                    });
                } else {
                    res.json({
                        success: false,
                        message: `⚠️ Kamera Canon tidak terdeteksi di USB Windows!\nPastikan kamera menyala, Wi-Fi di kamera OFF, dan gunakan kabel data USB langsung ke port laptop.`
                    });
                }
            }, 900);
        } else if (currentEngine === 'webcam') {
            res.json({ success: true, message: "✅ Mode Webcam / Capture Card (UVC) aktif & siap digunakan!" });
        } else if (currentEngine === 'sony' || currentEngine === 'nikon') {
            if (!fs.existsSync(dccGuiPath)) {
                return res.json({ success: false, message: "⚠️ File sdk/dcc/CameraControl.exe belum terpasang di folder aplikasi!" });
            }
            const ready = await pastikanDccDaemonAktif();
            if (!ready) {
                dccCameraConnected = false;
                return res.json({ success: false, message: "⚠️ Mesin digiCamControl gagal merespon. Coba klik Scan Ulang sekali lagi." });
            }

            const listRes = await jalankanDccRemote('/c list cameras', 10000);
            const cleanOut = listRes.clean;
            const lowOut = listRes.raw.toLowerCase();
            const isNotFound = !listRes.ok || !cleanOut || cleanOut === '[]' || cleanOut === 'null' || cleanOut === ':' || cleanOut.length < 3
                || lowOut.includes('no camera') || lowOut.includes('no connected device') || lowOut.includes('error');

            if (!isNotFound) {
                dccCameraConnected = true;
                dccDetectedModel = `${currentEngine.toUpperCase()} (${cleanOut})`;
                res.json({ success: true, message: `✅ Kamera ${currentEngine.toUpperCase()} terhubung & siap jepret!\nID: ${cleanOut}` });
            } else {
                dccCameraConnected = false;
                res.json({ success: false, message: `⚠️ Kamera ${currentEngine.toUpperCase()} belum terbaca. Pastikan kabel Micro-USB Data tercolok & USB Connection = PC Remote.` });
            }
        } else {
            const isConnected = await cekKameraUsbUniversal(currentEngine);
            if (isConnected) {
                res.json({ success: true, message: `✅ Berhasil! Kamera ${detectedCameraModelName || currentEngine.toUpperCase()} terdeteksi & siap digunakan.` });
            } else {
                res.json({ success: true, message: `ℹ️ Mode ${currentEngine.toUpperCase()} diaktifkan. Pastikan kamera tersambung ke USB.` });
            }
        }
    } catch (e) {
        console.error("Error Rescan Camera:", e.message);
        res.status(500).json({ success: false, message: "Kesalahan sistem saat memindai kamera." });
    }
});
// =========================================================================
// 🌟 SISTEM PEMBAYARAN LANGGANAN SAAS OTOMATIS (NEETPAY DEVELOPER)
// =========================================================================
const SAAS_NEETPAY_API_KEY = "np_live_b5fffbdfa6d1fae6c2485ba22442a615309379dcfb32a827";

expressApp.post('/api/saas/create-invoice', async (req, res) => {
    try {
        const { email, tier, duration, amount } = req.body;
        if (!email || !tier || !amount) {
            return res.status(400).json({ success: false, message: "Data transaksi tidak lengkap." });
        }

        const durasiClean = (duration || '1Bulan').toString().replace(/\s+/g, '');
        const orderId = `SUBS-${tier.toUpperCase()}-${durasiClean}-${Date.now()}`;
        const finalAmount = Number(amount);
        const autoWebhookUrl = global.publicTunnelUrl ? `${global.publicTunnelUrl}/api/payment/universal-webhook` : undefined;

        const npRes = await fetch('https://api.neetpay.web.id/v1/transactions', {
            method: 'POST',
            headers: {
                'Authorization': 'Bearer ' + SAAS_NEETPAY_API_KEY,
                'X-API-KEY': SAAS_NEETPAY_API_KEY,
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            },
            body: JSON.stringify({
                orderId: orderId,
                order_id: orderId,
                amount: finalAmount,
                customerName: email.split('@')[0],
                description: `Langganan Lacasabooth ${tier.toUpperCase()} (${duration})`,
                callback_url: autoWebhookUrl,
                webhook_url: autoWebhookUrl
            })
        });

        const npData = await npRes.json().catch(() => ({}));
        if (!npRes.ok || npData.success === false) {
            const errDetail = npData?.error?.details ? JSON.stringify(npData.error.details) : (npData.message || 'Gagal membuat tagihan NeetPay');
            
            // JARING PENGAMAN: Jika sesi GoBiz di NeetPay sedang kadaluarsa, berikan pesan ramah & arahkan ke WA Admin
            if (errDetail.toLowerCase().includes('no active payment account') || errDetail.toLowerCase().includes('gobiz')) {
                return res.status(400).json({ 
                    success: false, 
                    isMaintenance: true,
                    message: "Server QRIS Otomatis sedang sinkronisasi berkala. Silakan klik tombol di bawah untuk aktivasi instan via WhatsApp Admin." 
                });
            }
            return res.status(400).json({ success: false, message: `NeetPay: ${errDetail}` });
        }
        const d = npData.data || npData;
        const qrString = d.qrString || d.qr_string || d.qrContent || d.qr_content || d.qrisString || d.qris_string || d.qrCode || d.qr_code;
        if (!qrString) {
            return res.status(400).json({ success: false, message: "NeetPay tidak mengembalikan data QRIS." });
        }

        const qrcode = require('qrcode');
        const qrImageBase64 = await qrcode.toDataURL(qrString, {
            errorCorrectionLevel: 'H', type: 'image/png', margin: 2, width: 380
        });

        return res.json({
            success: true,
            orderId: orderId,
            amount: finalAmount,
            qrImage: qrImageBase64
        });
    } catch (error) {
        console.error("Error Create SaaS NeetPay:", error);
        res.status(500).json({ success: false, message: error.message });
    }
});

expressApp.get('/api/saas/check-status/:orderId', async (req, res) => {
    try {
        const { orderId } = req.params;
        const npRes = await fetch(`https://api.neetpay.web.id/v1/transactions/${orderId}`, {
            method: 'GET',
            headers: {
                'Authorization': 'Bearer ' + SAAS_NEETPAY_API_KEY,
                'X-API-KEY': SAAS_NEETPAY_API_KEY,
                'Accept': 'application/json'
            }
        });

        const npData = await npRes.json().catch(() => ({}));
        const d = npData.data || npData;
        const trxStatus = (d?.status || '').toString().toUpperCase();
        const isSuccess = (trxStatus === 'PAID' || trxStatus === 'SUCCESS' || trxStatus === 'SETTLEMENT' || trxStatus === 'COMPLETED');

        if (npRes.ok && isSuccess) {
            return res.json({ success: true, status: 'PAID' });
        }
        return res.json({ success: true, status: 'PENDING', debug: trxStatus || 'WAITING' });
    } catch (error) {
        console.error("Error Check Status SaaS NeetPay:", error);
        return res.json({ success: false, status: 'ERROR' });
    }
});


const qrcodeImg = require('qrcode'); 
const midtransClient = require('midtrans-client');

// --- 1. Database Sederhana QRIS (Ditambah Kunci Midtrans) ---
const qrisDataPath = path.join(userDataPath, 'qris_data.json'); // Membuat file penyimpanan permanen

let qrisSettings = {
    type: 'static', 
    gateway: 'midtrans', // <-- [BARU] Menyimpan nama penyedia payment gateway
    staticImageUrl: '/assets/qris_static.png',
    dynamicPrice: 35000,
    midtransServerKey: '', 
    midtransClientKey: '',
    cloudflareToken: '' 
};

// Mencegah data hilang saat restart dengan membaca file permanen
if (fs.existsSync(qrisDataPath)) {
    try {
        const savedData = JSON.parse(fs.readFileSync(qrisDataPath, 'utf8'));
        qrisSettings = { ...qrisSettings, ...savedData };
    } catch(e) { console.error("Gagal membaca qris_data.json"); }
}

// --- 2. API Pengaturan ---
expressApp.get('/api/settings/qris', (req, res) => {
    let currentToken = "";
    try {
        // Ambil token dari settings.json agar tampil di kolom saat dashboard dibuka
        if (fs.existsSync(settingsPath)) {
            const dbSet = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
            if (dbSet.global && dbSet.global.cloudflareToken) {
                currentToken = dbSet.global.cloudflareToken;
            }
        }
    } catch(e) {}
    res.json({ ...qrisSettings, cloudflareToken: currentToken });
});

expressApp.post('/api/settings/qris', (req, res) => {
   // 1. [PERBAIKAN] Tambahkan 'dynamicExtraPrice' ke dalam daftar tangkapan data
    const { type, gateway, dynamicPrice, dynamicExtraPrice, key1, key2, key3, cloudflareToken } = req.body;
    
    if (type) qrisSettings.type = type;
    if (gateway) qrisSettings.gateway = gateway; 
    if (dynamicPrice) qrisSettings.dynamicPrice = dynamicPrice;
    
    // 2. [BARU] Simpan Harga Extra Dinamis ke memori server
    if (dynamicExtraPrice !== undefined) qrisSettings.dynamicExtraPrice = dynamicExtraPrice; 
    
    // Simpan ke variabel global backend
    qrisSettings.key1 = key1 || "";
    qrisSettings.key2 = key2 || "";
    qrisSettings.key3 = key3 || "";
    
    // Tulis pengaturan QRIS ke file permanen qris_data.json
    fs.writeFileSync(qrisDataPath, JSON.stringify(qrisSettings, null, 2));
    
    // Masukkan Cloudflare Token ke settings.json agar dibaca oleh fungsi startCloudflareTunnel
    if (cloudflareToken !== undefined) {
        try {
            if (fs.existsSync(settingsPath)) {
                let dbSet = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
                if (!dbSet.global) dbSet.global = {};
                
                // Deteksi apakah ada perubahan token
                const isTokenChanged = dbSet.global.cloudflareToken !== cloudflareToken;
                
                dbSet.global.cloudflareToken = cloudflareToken;
                fs.writeFileSync(settingsPath, JSON.stringify(dbSet, null, 2));
                
                // Langsung sambungkan ke Cloudflare tanpa perlu restart aplikasi
                if (isTokenChanged) {
                    console.log("🔄 Token baru terdeteksi! Menyambungkan ulang Cloudflare Tunnel...");
                    startCloudflareTunnel();
                }
            }
        } catch(e) {
            console.error("Gagal menyimpan token Cloudflare:", e);
        }
    }
    
    res.json({ success: true, message: 'Pengaturan QRIS disimpan & Tunnel aktif!', data: qrisSettings });
});
// =======================================================
// 📊 MESIN ANALITIK & REKAP OMZET PERMANEN (LOKAL WIB)
// =======================================================
const analyticsLedgerPath = path.join(userDataPath, 'analytics_ledger.json');
const pendingOrderMeta = {}; // Menyimpan metadata order QRIS Dinamis sementara sebelum lunas

function getLocalDateParts(ts = Date.now()) {
    const d = new Date(ts);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return {
        dateKey: `${yyyy}-${mm}-${dd}`,
        monthKey: `${yyyy}-${mm}`,
        timeStr: `${hh}:${mi}`
    };
}

function readAnalyticsLedger() {
    const data = safeReadJson(analyticsLedgerPath, []);
    return Array.isArray(data) ? data : [];
}

function saveAnalyticsLedger(list) {
    // Simpan maksimal 10.000 catatan terakhir agar file tetap cepat & ringan
    const trimmed = list.length > 10000 ? list.slice(0, 10000) : list;
    atomicWriteJson(analyticsLedgerPath, trimmed);
}

function catatTransaksiAnalitik(entry) {
    try {
        if (!entry || !entry.id) return false;
        const ledger = readAnalyticsLedger();
        // Anti duplikat (jika webhook dan polling sama-sama melaporkan lunas)
        if (ledger.some(item => item.id === entry.id)) return false;

        const ts = entry.timestamp || Date.now();
        const parts = getLocalDateParts(ts);

        const record = {
            id: String(entry.id),
            sessionId: entry.sessionId || null,
            timestamp: ts,
            dateKey: parts.dateKey,
            monthKey: parts.monthKey,
            timeStr: parts.timeStr,
            type: entry.type || 'session', // 'session' | 'extra_print'
            paymentMethod: entry.paymentMethod || 'free', // 'qris_dynamic' | 'qris_static' | 'cash' | 'voucher' | 'free'
            gateway: entry.gateway || '',
            amount: Math.max(0, parseInt(entry.amount) || 0),
            baseAmount: Math.max(0, parseInt(entry.baseAmount ?? entry.amount) || 0),
            discountCode: entry.discountCode || '',
            discountAmount: Math.max(0, parseInt(entry.discountAmount) || 0),
            mode: entry.mode || activeEvent?.mode || 'photobooth',
            eventName: entry.eventName || activeEvent?.judul || 'Tanpa Event'
        };

        ledger.unshift(record);
        saveAnalyticsLedger(ledger);
        return true;
    } catch (e) {
        console.error('❌ [ANALYTICS ERROR]:', e.message);
        return false;
    }
}

function catatQrisDinamisLunas(orderId, fallbackNominal = null) {
    if (!orderId) return;
    const meta = pendingOrderMeta[orderId] || {};
    const isExtra = meta.isExtraPrint ?? String(orderId).startsWith('EXTRAPRINT-');
    const amountFinal = meta.amount !== undefined
        ? meta.amount
        : (fallbackNominal ? parseInt(fallbackNominal) : parseInt(isExtra ? (qrisSettings.dynamicExtraPrice || 15000) : (qrisSettings.dynamicPrice || 35000)));

    catatTransaksiAnalitik({
        id: orderId,
        type: isExtra ? 'extra_print' : 'session',
        paymentMethod: 'qris_dynamic',
        gateway: meta.gateway || qrisSettings.gateway || '',
        amount: amountFinal,
        baseAmount: meta.baseAmount || amountFinal,
        discountCode: meta.discountCode || '',
        discountAmount: meta.discountAmount || 0,
        mode: meta.mode || activeEvent?.mode || 'photobooth',
        eventName: meta.eventName || activeEvent?.judul || 'Tanpa Event'
    });
    delete pendingOrderMeta[orderId];
}

function catatSesiSelesaiKeAnalitik(sessionId, modeOverride = null) {
    try {
        if (!sessionId) return;
        const ledger = readAnalyticsLedger();
        const modeFinal = modeOverride || activeEvent?.mode || 'photobooth';
        const eventFinal = activeEvent?.judul || 'Tanpa Event';

        // 1. Jika sesi ini sudah tercatat sebelumnya, lewati
        if (ledger.some(r => r.sessionId === sessionId || r.id === `SESS-${sessionId}`)) return;

        // 2. Cocokkan dengan pembayaran QRIS Dinamis / Voucher / Cash yang baru masuk (maks 25 menit terakhir) dan belum dikaitkan ke sesi
        const now = Date.now();
        const matchIdx = ledger.findIndex(r =>
            r.type === 'session' &&
            !r.sessionId &&
            ['qris_dynamic', 'voucher', 'cash'].includes(r.paymentMethod) &&
            (now - (r.timestamp || 0)) <= 25 * 60 * 1000
        );

        if (matchIdx !== -1) {
            ledger[matchIdx].sessionId = sessionId;
            ledger[matchIdx].mode = modeFinal;
            if (!ledger[matchIdx].eventName || ledger[matchIdx].eventName === 'Tanpa Event') {
                ledger[matchIdx].eventName = eventFinal;
            }
            saveAnalyticsLedger(ledger);
            return;
        }

        // 3. Jika bukan QRIS Dinamis / Voucher -> cek apakah event berbayar QRIS Statis atau Event Gratis
        const isPaidEvent = activeEvent?.payment === 'with_payment';
        const isStaticQris = (qrisSettings?.type || 'static') === 'static';
        const cfg = safeReadJson(settingsPath, {});
        const staticPrice = parseInt(cfg.global?.qrisPriceStatic) || 35000;

        catatTransaksiAnalitik({
            id: `SESS-${sessionId}`,
            sessionId,
            type: 'session',
            paymentMethod: (isPaidEvent && isStaticQris) ? 'qris_static' : 'free',
            amount: (isPaidEvent && isStaticQris) ? staticPrice : 0,
            mode: modeFinal,
            eventName: eventFinal
        });
    } catch (e) {
        console.warn('⚠️ [ANALYTICS SESI]:', e.message);
    }
}

// API Lengkap Laporan Analitik & Keuangan (Harian, Bulanan, & Rincian Transaksi)
expressApp.get('/api/analytics', (req, res) => {
    try {
        const ledger = readAnalyticsLedger();
        const filterMonth = (req.query.month || 'all').trim(); // 'all' atau 'YYYY-MM'
        const nowParts = getLocalDateParts();

        const namaBulan = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
        const formatLabelBulan = (mKey) => {
            const [y, m] = String(mKey || '').split('-');
            const idx = parseInt(m, 10) - 1;
            return (y && idx >= 0 && idx < 12) ? `${namaBulan[idx]} ${y}` : mKey;
        };

        // Kumpulkan daftar bulan yang tersedia untuk dropdown filter
        const monthSet = new Set([nowParts.monthKey]);
        ledger.forEach(r => { if (r.monthKey) monthSet.add(r.monthKey); });
        const availableMonths = [...monthSet].sort((a, b) => b.localeCompare(a)).map(mKey => ({
            key: mKey,
            label: formatLabelBulan(mKey)
        }));

        // Hitung ringkasan global (Hari Ini & Bulan Aktif)
        const targetMonthForKpi = filterMonth === 'all' ? nowParts.monthKey : filterMonth;
        const summary = {
            todayDate: nowParts.dateKey,
            selectedMonthLabel: filterMonth === 'all' ? formatLabelBulan(nowParts.monthKey) : formatLabelBulan(filterMonth),
            todayRevenue: 0,
            todaySessions: 0,
            todayExtraPrints: 0,
            monthRevenue: 0,
            monthSessions: 0,
            monthPaidSessions: 0,
            monthFreeVoucher: 0,
            monthExtraPrints: 0,
            monthExtraRevenue: 0,
            totalAllRevenue: 0,
            totalAllSessions: 0
        };

        const dailyMap = {};
        const monthlyMap = {};

        ledger.forEach(r => {
            const amt = parseInt(r.amount) || 0;
            const isSession = r.type === 'session';
            const isExtra = r.type === 'extra_print';
            const isPaid = amt > 0;

            summary.totalAllRevenue += amt;
            if (isSession) summary.totalAllSessions++;

            if (r.dateKey === nowParts.dateKey) {
                summary.todayRevenue += amt;
                if (isSession) summary.todaySessions++;
                if (isExtra) summary.todayExtraPrints++;
            }

            if (r.monthKey === targetMonthForKpi) {
                summary.monthRevenue += amt;
                if (isSession) {
                    summary.monthSessions++;
                    if (isPaid) summary.monthPaidSessions++;
                    else summary.monthFreeVoucher++;
                }
                if (isExtra) {
                    summary.monthExtraPrints++;
                    summary.monthExtraRevenue += amt;
                }
            }

            // Rekap Bulanan (selalu semua bulan agar mudah bandingkan antar bulan)
            const mk = r.monthKey || nowParts.monthKey;
            if (!monthlyMap[mk]) {
                monthlyMap[mk] = {
                    monthKey: mk,
                    label: formatLabelBulan(mk),
                    sessions: 0,
                    paidSessions: 0,
                    freeVoucherSessions: 0,
                    extraPrints: 0,
                    sessionRevenue: 0,
                    extraRevenue: 0,
                    totalRevenue: 0
                };
            }
            const mb = monthlyMap[mk];
            mb.totalRevenue += amt;
            if (isSession) {
                mb.sessions++;
                mb.sessionRevenue += amt;
                if (isPaid) mb.paidSessions++;
                else mb.freeVoucherSessions++;
            } else if (isExtra) {
                mb.extraPrints++;
                mb.extraRevenue += amt;
            }

            // Rekap Harian (ikuti filter bulan jika dipilih)
            if (filterMonth === 'all' || r.monthKey === filterMonth) {
                const dk = r.dateKey || nowParts.dateKey;
                if (!dailyMap[dk]) {
                    dailyMap[dk] = {
                        dateKey: dk,
                        sessions: 0,
                        paidSessions: 0,
                        freeVoucherSessions: 0,
                        extraPrints: 0,
                        sessionRevenue: 0,
                        extraRevenue: 0,
                        totalRevenue: 0
                    };
                }
                const db = dailyMap[dk];
                db.totalRevenue += amt;
                if (isSession) {
                    db.sessions++;
                    db.sessionRevenue += amt;
                    if (isPaid) db.paidSessions++;
                    else db.freeVoucherSessions++;
                } else if (isExtra) {
                    db.extraPrints++;
                    db.extraRevenue += amt;
                }
            }
        });

        const daily = Object.values(dailyMap).sort((a, b) => b.dateKey.localeCompare(a.dateKey));
        const monthly = Object.values(monthlyMap).sort((a, b) => b.monthKey.localeCompare(a.monthKey));
        const filteredTransactions = (filterMonth === 'all'
            ? ledger
            : ledger.filter(r => r.monthKey === filterMonth)
        ).slice(0, 150);

        res.json({
            success: true,
            summary,
            availableMonths,
            daily,
            monthly,
            transactions: filteredTransactions
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// Reset Data Analitik
expressApp.post('/api/analytics/clear', (req, res) => {
    try {
        saveAnalyticsLedger([]);
        res.json({ success: true, message: 'Semua data laporan analitik berhasil dibersihkan!' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});
// =======================================================
// 🎟️ SISTEM DATABASE VOUCHER & DISKON MASSAL
// =======================================================
const vouchersPath = path.join(userDataPath, 'vouchers.json');
if (!fs.existsSync(vouchersPath)) {
    fs.writeFileSync(vouchersPath, JSON.stringify([], null, 2));
}

function readVouchers() {
    try { return JSON.parse(fs.readFileSync(vouchersPath, 'utf8')); } catch (e) { return []; }
}
function saveVouchers(list) {
    fs.writeFileSync(vouchersPath, JSON.stringify(list, null, 2));
}

// 1. Ambil daftar semua voucher/diskon
expressApp.get('/api/vouchers', (req, res) => {
    res.json({ success: true, vouchers: readVouchers() });
});

// 2. Generate Massal (Bulk Generate)
expressApp.post('/api/vouchers/generate', (req, res) => {
    try {
        const { type, prefix = '', count = 10, amount = 0 } = req.body;
        let list = readVouchers();
        let existingCodes = new Set(list.map(v => v.code));
        let generated = [];

        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // Tanpa huruf O/0/I/1 yang membingungkan saat dicetak
        const makeRandom = (len = 5) => {
            let s = '';
            for (let i = 0; i < len; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
            return s;
        };

        for (let i = 0; i < count; i++) {
            let code = '';
            do {
                code = `${prefix}${makeRandom(5)}`.toUpperCase();
            } while (existingCodes.has(code));

            existingCodes.add(code);
            const item = {
                code,
                type: type === 'discount' ? 'discount' : 'voucher',
                amount: type === 'discount' ? parseInt(amount) : 0,
                isUsed: false,
                createdAt: new Date().toISOString()
            };
            list.unshift(item);
            generated.push(item);
        }

        saveVouchers(list);
        res.json({ success: true, generated });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// 3. Validasi Voucher / Diskon dari Layar Klien
expressApp.post('/api/validate-voucher', (req, res) => {
    const { code, expectedType } = req.body;
    if (!code) return res.json({ success: false, message: "Kode kosong!" });

    let list = readVouchers();
    const cleanInput = code.trim().toUpperCase().replace(/[-_\s]/g, '');
    const idx = list.findIndex(v => v.code.toUpperCase().replace(/[-_\s]/g, '') === cleanInput);

    if (idx === -1) return res.json({ success: false, message: "Kode tidak ditemukan!" });
    if (list[idx].isUsed) return res.json({ success: false, message: "Kode ini sudah pernah digunakan!" });
    if (expectedType && list[idx].type !== expectedType) {
        return res.json({ success: false, message: `Kode ini adalah kode ${list[idx].type}, bukan ${expectedType}!` });
    }

    // Jika ini voucher gratis (langsung klaim), tandai terpakai sekarang
    if (list[idx].type === 'voucher') {
        list[idx].isUsed = true;
        list[idx].usedAt = new Date().toISOString();
        saveVouchers(list);
        catatTransaksiAnalitik({
         id: `VCH-${list[idx].code}`,
         type: 'session',
         paymentMethod: 'voucher',
         amount: 0,
         discountCode: list[idx].code,
         mode: activeEvent?.mode || 'photobooth',
         eventName: activeEvent?.judul || 'Tanpa Event'
     });
    }

    res.json({ success: true, voucher: list[idx] });
});

// 4. Hapus Semua Voucher
expressApp.post('/api/vouchers/clear', (req, res) => {
    saveVouchers([]);
    res.json({ success: true });
});

function markDiscountUsedIfPending(orderId, paidNominal = null) {
    catatQrisDinamisLunas(orderId, paidNominal);
    const code = pendingDiscountOrders[orderId];
    if (!code) return;
    let vList = readVouchers();
    const idx = vList.findIndex(v => v.code === code);
    if (idx !== -1 && !vList[idx].isUsed) {
        vList[idx].isUsed = true;
        vList[idx].usedAt = new Date().toISOString();
        saveVouchers(vList);
        console.log(`✅ [DISKON TERPAKAI PERMANEN] Kode ${code} hangus karena Order ${orderId} telah LUNAS.`);
    }
    delete pendingDiscountOrders[orderId];
}
// --- 3. API Generate QRIS Multi-Gateway (Mesin Otak Super) ---
// Variabel penyimpan kupon diskon yang sedang dipakai di order aktif (belum lunas)
const pendingDiscountOrders = {};

expressApp.all('/api/payment/qris-dynamic', async (req, res) => {
    try {
        let reqAmount = (req.method === 'POST' && req.body && req.body.amount) ? parseInt(req.body.amount) :
                        (req.query && req.query.amount) ? parseInt(req.query.amount) : null;
        
        // 1. Ambil harga awal
        const basePrice = reqAmount ? reqAmount : parseInt(qrisSettings.dynamicPrice || 35000);
        let amount = basePrice;
        if (!amount || amount <= 0) throw new Error("Harga belum diatur di Dashboard.");

        const orderPrefix = reqAmount ? 'EXTRAPRINT-' : 'PHOTOBOOTH-';
        const orderId = orderPrefix + Date.now();

        // 2. Potong harga jika ada kode diskon (?discount=KODE)
        // PENTING: Jangan tandai isUsed = true sekarang agar jika halaman di-refresh atau ganti gateway ke DOKU, diskon tetap memotong!
        const rawDiscount = (req.query && req.query.discount) ? req.query.discount : (req.body && req.body.discount ? req.body.discount : "");
        const discountCode = rawDiscount.toString().trim().toUpperCase().replace(/[-_\s]/g, '');
        let appliedDiscountCode = '';
        let appliedDiscountAmount = 0;

        if (discountCode) {
            let vList = readVouchers();
            const dIdx = vList.findIndex(v => v.code.toUpperCase().replace(/[-_\s]/g, '') === discountCode && v.type === 'discount' && !v.isUsed);
            if (dIdx !== -1) {
                const potongan = parseInt(vList[dIdx].amount) || 0;
                amount = Math.max(1000, basePrice - potongan);
                pendingDiscountOrders[orderId] = vList[dIdx].code; // Catat untuk dihanguskan saat LUNAS nanti
                appliedDiscountCode = vList[dIdx].code;
                appliedDiscountAmount = potongan;
                console.log(`🏷️ [DISKON AKTIF] Kode ${vList[dIdx].code} diterapkan ke ${qrisSettings.gateway.toUpperCase()}! Harga awal Rp ${basePrice} -> Rp ${amount}`);
            } else {
                console.log(`⚠️ [DISKON GAGAL] Kode '${rawDiscount}' tidak ditemukan atau sudah terpakai.`);
            }
        }

        const gateway = qrisSettings.gateway || 'midtrans';
        const key1 = qrisSettings.key1 ? qrisSettings.key1.trim() : "";
        const key2 = qrisSettings.key2 ? qrisSettings.key2.trim() : "";
        const key3 = qrisSettings.key3 ? qrisSettings.key3.trim() : "";
        let qrString = ""; 
        let checkoutUrlFallback = null;
        const autoWebhookUrl = global.publicTunnelUrl ? `${global.publicTunnelUrl}/api/payment/universal-webhook` : undefined;

        // 🧠 1. OTAK MIDTRANS & GOBIZ
        if (gateway === 'midtrans' || gateway === 'gobiz') {
            if (!key1) throw new Error("Server Key Midtrans belum diisi!");
            const isProd = !key1.includes('SB-'); 
            const coreApi = new midtransClient.CoreApi({ isProduction: isProd, serverKey: key1, clientKey: key2 });
            const chargeRes = await coreApi.charge({ payment_type: "gopay", transaction_details: { gross_amount: amount, order_id: orderId } });
            if (chargeRes.status_code !== '201') throw new Error(`Midtrans: ${chargeRes.status_message}`);
            const actionData = chargeRes.actions.find(a => a.name === 'generate-qr-code');
            qrString = actionData.url; 
        }
        
        // 🧠 2. OTAK XENDIT
        else if (gateway === 'xendit') {
            if (!key1) throw new Error("Secret API Key Xendit belum diisi!");
            const authHeader = 'Basic ' + Buffer.from(key1 + ':').toString('base64');
            const xenRes = await fetch('https://api.xendit.co/qr_codes', {
                method: 'POST',
                headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
                body: JSON.stringify({ reference_id: orderId, type: 'DYNAMIC', currency: 'IDR', amount: amount })
            });
            const xenData = await xenRes.json();
            if (!xenRes.ok) throw new Error(`Xendit: ${xenData.message}`);
            qrString = xenData.qr_string;
        } 
        
        // 🧠 3. OTAK TRIPAY
        else if (gateway === 'tripay') {
            if (!key1 || !key2 || !key3) throw new Error("API Key, Merchant Code, dan Private Key Tripay wajib diisi lengkap!");
            const signature = crypto.createHmac('sha256', key3).update(key2 + orderId + amount).digest('hex');
            const tpRes = await fetch('https://tripay.co.id/api/transaction/create', {
                method: 'POST',
                headers: { 'Authorization': 'Bearer ' + key1, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    method: 'QRIS', merchant_ref: orderId, amount: amount, 
                    customer_name: 'Guest Photobooth', customer_email: 'guest@lacasabooth.id', customer_phone: '081234567890',
                    order_items: [{ sku: 'PB', name: 'Photobooth Session', price: amount, quantity: 1 }],
                    signature: signature
                })
            });
            const tpData = await tpRes.json();
            if (!tpData.success) throw new Error(`Tripay: ${tpData.message}`);
            qrString = tpData.data.qr_string;
        } 
        
        // 🧠 4. OTAK DUITKU
        else if (gateway === 'duitku') {
            if (!key1 || !key2) throw new Error("API Key dan Merchant Code Duitku belum diisi!");
            const signatureDuitku = crypto.createHash('md5').update(key2 + orderId + amount + key1).digest('hex');
            const dkRes = await fetch('https://api-prod.duitku.com/api/merchant/v2/inquiry', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    merchantCode: key2, paymentAmount: amount, merchantOrderId: orderId,
                    productDetails: 'Photobooth', email: 'guest@lacasabooth.id',
                    paymentMethod: 'Q1', 
                    signature: signatureDuitku
                })
            });
            const dkData = await dkRes.json();
            if (dkData.statusCode !== '00') throw new Error(`Duitku: ${dkData.statusMessage}`);
            qrString = dkData.qrString; 
        } 
        
        // 🧠 5. OTAK DOKU (JOKUL CHECKOUT QRIS LOCKED + AUTO EXTRACT QR)
        else if (gateway === 'doku') {
            if (!key1 || !key2) throw new Error("Secret Key dan Client ID DOKU belum diisi!");
            
            const isSandbox = key2.startsWith('SB-') || key1.startsWith('SB-') || key3.toLowerCase() === 'sandbox';
            const cleanClientId = key2.replace('SB-', '').trim(); 
            const cleanSecretKey = key1.trim();
            const dokuBaseUrl = isSandbox ? 'https://api-sandbox.doku.com' : 'https://api.doku.com';

            const targetPath = '/checkout/v1/payment'; 
            const timestamp = new Date().toISOString().slice(0, 19) + 'Z';
            const requestId = crypto.randomUUID ? crypto.randomUUID() : 'qr-' + Date.now();

            const bodyPayload = {
                order: {
                    amount: parseInt(amount),
                    invoice_number: orderId,
                    currency: "IDR",
                    callback_url: "https://lacasaphoto.id",
                    line_items: [
                        { name: "Sesi Photobooth", price: parseInt(amount), quantity: 1 }
                    ]
                },
                payment: {
                    payment_due_date: 15,
                    payment_method_types: ["QRIS"]
                },
                customer: {
                    id: "GUEST-" + orderId,
                    name: "Guest Photobooth",
                    email: "guest@lacasaphoto.id",
                    phone: "6281234567890"
                }
            };

            const jsonBody = JSON.stringify(bodyPayload);
            const digest = crypto.createHash('sha256').update(jsonBody).digest('base64');
            const sigComponent = `Client-Id:${cleanClientId}\nRequest-Id:${requestId}\nRequest-Timestamp:${timestamp}\nRequest-Target:${targetPath}\nDigest:${digest}`;
            const signatureDoku = 'HMACSHA256=' + crypto.createHmac('sha256', cleanSecretKey).update(sigComponent).digest('base64');

            const dokuRes = await fetch(dokuBaseUrl + targetPath, {
                method: 'POST',
                headers: {
                    'Client-Id': cleanClientId, 
                    'Request-Id': requestId, 
                    'Request-Timestamp': timestamp,
                    'Signature': signatureDoku, 
                    'Content-Type': 'application/json'
                },
                body: jsonBody
            });

            const dokuData = await dokuRes.json().catch(() => ({}));

            if (!dokuRes.ok) {
                let errMsg = dokuData?.error?.message || dokuData?.response?.message || dokuData?.message || JSON.stringify(dokuData);
                throw new Error(`DOKU: ${errMsg}`);
            }

            let extractedQr = dokuData?.response?.qr_content || dokuData?.response?.payment?.qr_content || dokuData?.qr_content || dokuData?.qr_code;
            const checkoutUrl = dokuData?.response?.payment?.url;

            if (!extractedQr && checkoutUrl) {
                try {
                    const pageRes = await fetch(checkoutUrl);
                    const pageHtml = await pageRes.text();
                    const qrisMatch = pageHtml.match(/000201[0-9A-Za-z.\-_/@\s]{50,500}6304[0-9A-Fa-f]{4}/);
                    if (qrisMatch && qrisMatch[0]) {
                        extractedQr = qrisMatch[0].trim();
                        console.log("✅ [DOKU] Berhasil mengekstrak String QRIS Murni (EMVCo)!");
                    }
                } catch (scrapeErr) {
                    console.log("ℹ️ [DOKU] Menggunakan URL Checkout QRIS langsung.");
                }
            }

            checkoutUrlFallback = checkoutUrl || null;
            qrString = extractedQr || checkoutUrl;

            if (!qrString) {
                throw new Error("DOKU: Gagal mendapatkan data QRIS dari respons server.");
            }
        }
        
        // 🧠 6. OTAK NEETPAY (FIXED 100% - Menggunakan camelCase 'orderId')
        else if (gateway === 'neetpay') {
            if (!key1) throw new Error("API Key NeetPay belum diisi!");
            const cleanAmount = Number(amount);

            const npRes = await fetch('https://api.neetpay.web.id/v1/transactions', {
                method: 'POST',
                headers: { 
                    'Authorization': 'Bearer ' + key1,
                    'X-API-KEY': key1,
                    'Content-Type': 'application/json',
                    'Accept': 'application/json'
                },
                body: JSON.stringify({ 
                  orderId: orderId,
                  order_id: orderId,
                  amount: cleanAmount,
                  customerName: "Guest Photobooth",
                  description: "Sesi Photobooth",
                  callback_url: autoWebhookUrl,
                  webhook_url: autoWebhookUrl
              })
            });
            
            const npData = await npRes.json().catch(() => ({}));
            if (!npRes.ok || npData.success === false) {
                const errDetail = npData?.error?.details ? JSON.stringify(npData.error.details) : (npData.message || 'Gagal generate QRIS');
                throw new Error(`NeetPay: ${errDetail}`);
            }
            
            // Tangkap teks QR String dari balasan server NeetPay (mendukung berbagai struktur objek data)
            const d = npData.data || npData;
            qrString = d.qrString || d.qr_string || d.qrContent || d.qr_content || d.qrisString || d.qris_string || d.qrCode || d.qr_code;
        }
        // --- KONVERSI DATA QR KE GAMBAR YANG BISA DILIHAT KLIEN ---
        if (!qrString) throw new Error("Gagal mengekstrak QR String dari penyedia.");
        
        const qrcode = require('qrcode');
        const qrImageBase64 = await qrcode.toDataURL(qrString, {
            errorCorrectionLevel: 'H', type: 'image/png', margin: 2, width: 400
        });
        pendingOrderMeta[orderId] = {
         isExtraPrint: Boolean(reqAmount),
         amount,
         baseAmount: basePrice,
         discountCode: appliedDiscountCode,
         discountAmount: appliedDiscountAmount,
         gateway,
         mode: activeEvent?.mode || 'photobooth',
         eventName: activeEvent?.judul || 'Tanpa Event'
     };

        res.json({ 
            success: true, 
            qrImage: qrImageBase64, 
            amount: amount, 
            orderId: orderId,
            checkoutUrl: checkoutUrlFallback,
            isRawQris: qrString.startsWith('000201') // True jika murni EMVCo QRIS
        });
    } catch (error) {
        console.error('Payment Gateway Error:', error.message);
        res.status(500).json({ success: false, message: error.message });
    }
});

// --- 4. UNIVERSAL WEBHOOK (Menerima sinyal bayar lunas dari semua Gateway) ---
expressApp.post('/api/payment/universal-webhook', async (req, res) => {
    try {
        const notif = req.body;
        const gateway = qrisSettings.gateway || 'midtrans';
        let isLunas = false;
        let invoiceId = "";
        let nominal = 0;

        // Mesin Pendeteksi Webhook
        if (gateway === 'midtrans' || gateway === 'gobiz') {
            isLunas = (notif.transaction_status === 'capture' || notif.transaction_status === 'settlement');
            invoiceId = notif.order_id;
            nominal = notif.gross_amount;
        } 
        else if (gateway === 'xendit') {
            isLunas = (notif.status === 'COMPLETED' || notif.status === 'PAID');
            invoiceId = notif.external_id || notif.reference_id;
            nominal = notif.amount;
        } 
        else if (gateway === 'tripay') {
            isLunas = (notif.status === 'PAID');
            invoiceId = notif.merchant_ref;
            nominal = notif.total_amount;
        }
        else if (gateway === 'duitku') {
            isLunas = (notif.resultCode === '00');
            invoiceId = notif.merchantOrderId;
            nominal = notif.amount;
        }
        else if (gateway === 'doku') {
            const trxStatus = (notif?.transaction?.status || notif?.order?.status || '').toString().toUpperCase();
            isLunas = (trxStatus === 'SUCCESS' || trxStatus === 'PAID' || trxStatus === 'SETTLEMENT');
            invoiceId = notif?.order?.invoice_number || "";
            nominal = notif?.order?.amount || 0;
            
        }
        // 🚀 TAMBAHKAN LOGIKA NEETPAY DI SINI:
        else if (gateway === 'neetpay') {
            isLunas = (notif.status === 'PAID' || notif.status === 'SUCCESS');
            invoiceId = notif.orderId || notif.order_id || notif.reference;
            nominal = notif.amount;
        }

        // Tembak Sinyal UI Klien agar lanjut foto
        if (isLunas && invoiceId) {
            console.log(`[WEBHOOK] ✅ Uang Rp${nominal} masuk dari ${gateway.toUpperCase()}! Order ID: ${invoiceId}`);
            io.emit('payment-success', { orderId: invoiceId, amount: nominal });
            markDiscountUsedIfPending(invoiceId, nominal);
        }

        // Balas 200 OK agar server gateway berhenti mengirim spam ping
        res.status(200).send({ success: true, message: 'Webhook Received' }); 
    } catch (error) {
        console.error("Error webhook:", error);
        res.status(500).send('Internal Server Error');
    }
});
// --- 4. API Cek Status Pembayaran Universal (Dinamis per Klien) ---
expressApp.get('/api/payment/check-status/:orderId', async (req, res) => {
    try {
        const gateway = qrisSettings.gateway || 'midtrans';
        const orderId = req.params.orderId;
        const key1 = qrisSettings.key1 ? qrisSettings.key1.trim() : "";
        const key2 = qrisSettings.key2 ? qrisSettings.key2.trim() : "";

        // 1. Midtrans / GoBiz
        if (gateway === 'midtrans' || gateway === 'gobiz') {
            if (!key1) return res.json({ success: false, status: 'not_found' });
            const isProd = !key1.includes('SB-');
            const coreApi = new midtransClient.CoreApi({ isProduction: isProd, serverKey: key1, clientKey: key2 });
            const statusResponse = await coreApi.transaction.status(orderId);
            if (statusResponse.transaction_status === 'settlement' || statusResponse.transaction_status === 'capture') {
                markDiscountUsedIfPending(orderId);
            }
            return res.json({ success: true, status: statusResponse.transaction_status });
        }

        // 2. Tripay
        else if (gateway === 'tripay') {
            if (!key1) return res.json({ success: false, status: 'not_found' });
            const tpRes = await fetch(`https://tripay.co.id/api/transaction/detail?reference=${orderId}`, {
                method: 'GET', headers: { 'Authorization': 'Bearer ' + key1 }
            });
            const tpData = await tpRes.json();
            if (tpData.success) {
                const isPaid = tpData.data.status === 'PAID';
                if (isPaid) markDiscountUsedIfPending(orderId);
                return res.json({ success: true, status: isPaid ? 'settlement' : 'pending' });
            }
        }

        // 3. Duitku
        else if (gateway === 'duitku') {
            if (!key1 || !key2) return res.json({ success: false, status: 'not_found' });
            const signature = crypto.createHash('md5').update(key2 + orderId + key1).digest('hex');
            const dkRes = await fetch('https://api-prod.duitku.com/api/merchant/v2/transactionStatus', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ merchantCode: key2, merchantOrderId: orderId, signature: signature })
            });
            const dkData = await dkRes.json();
            const isPaid = dkData.statusCode === '00';
            if (isPaid) markDiscountUsedIfPending(orderId);
            return res.json({ success: true, status: isPaid ? 'settlement' : 'pending' });
        }

        // 4. NeetPay
        else if (gateway === 'neetpay') {
            if (!key1) return res.json({ success: false, status: 'not_found' });
            const npRes = await fetch(`https://api.neetpay.web.id/v1/transactions/${orderId}`, {
                method: 'GET',
                headers: { 'Authorization': 'Bearer ' + key1, 'X-API-KEY': key1, 'Accept': 'application/json' }
            });
            const npData = await npRes.json().catch(() => ({}));
            if (npRes.ok) {
                const rawSt = (npData?.data?.status || npData?.status || '').toString().toUpperCase();
                const isPaid = (rawSt === 'PAID' || rawSt === 'SUCCESS' || rawSt === 'SETTLEMENT' || rawSt === 'COMPLETED');
                if (isPaid) markDiscountUsedIfPending(orderId);
                return res.json({ success: true, status: isPaid ? 'settlement' : 'pending' });
            }
        }

        // 5. DOKU
        else if (gateway === 'doku') {
            if (!key1 || !key2) return res.json({ success: false, status: 'not_found' });
            const isProd = !key2.startsWith('SB-');
            const cleanClientId = key2.replace('SB-', '');
            const dokuBaseUrl = isProd ? 'https://api.doku.com' : 'https://api-sandbox.doku.com';
            const timestamp = new Date().toISOString().slice(0, 19) + 'Z';
            const requestId = 'req-chk-' + Date.now();
            const targetPath = `/orders/v1/status/${orderId}`;
            const sigComponent = `Client-Id:${cleanClientId}\nRequest-Id:${requestId}\nRequest-Timestamp:${timestamp}\nRequest-Target:${targetPath}`;
            const signatureDoku = 'HMACSHA256=' + crypto.createHmac('sha256', key1).update(sigComponent).digest('base64');

            const dokuRes = await fetch(dokuBaseUrl + targetPath, {
                method: 'GET',
                headers: { 'Client-Id': cleanClientId, 'Request-Id': requestId, 'Request-Timestamp': timestamp, 'Signature': signatureDoku }
            });
            const dokuData = await dokuRes.json().catch(() => ({}));
            const trxStatus = (dokuData?.transaction?.status || dokuData?.order?.status || '').toString().toUpperCase();
            if (dokuRes.ok && (trxStatus === 'SUCCESS' || trxStatus === 'PAID' || trxStatus === 'SETTLEMENT')) {
                markDiscountUsedIfPending(orderId);
                return res.json({ success: true, status: 'settlement' });
            }
            return res.json({ success: true, status: 'pending' });
        }

        // 6. Xendit
        else if (gateway === 'xendit') {
            if (!key1) return res.json({ success: false, status: 'not_found' });
            const authHeader = 'Basic ' + Buffer.from(key1 + ':').toString('base64');
            const xenRes = await fetch(`https://api.xendit.co/qr_codes?external_id=${orderId}`, {
                method: 'GET', headers: { 'Authorization': authHeader }
            });
            const xenData = await xenRes.json();
            if (xenRes.ok && xenData.data && xenData.data.length > 0) {
                const isPaid = (xenData.data[0].status === 'COMPLETED' || xenData.data[0].status === 'PAID');
                if (isPaid) markDiscountUsedIfPending(orderId);
                return res.json({ success: true, status: isPaid ? 'settlement' : 'pending' });
            }
            return res.json({ success: true, status: 'pending' });
        }

        return res.json({ success: true, status: 'pending' });
    } catch (error) {
        console.error("Gagal cek status manual:", error.message);
        res.json({ success: false, status: 'not_found' });
    }
});
// =======================================================
// 🌐 [OTOMASI PENUH] CLOUDFLARE TUNNEL (ZERO-CONFIG OTOMATIS)
// =======================================================
let cfTunnelProcess = null;
let isIntentionalRestart = false;
global.publicTunnelUrl = ""; 

function startCloudflareTunnel() {
    try {
        const cloudflaredPath = path.join(__dirname, 'cloudflared.exe').replace('app.asar', 'app.asar.unpacked');
        if (!fs.existsSync(cloudflaredPath)) {
            console.log("⚠️ [CLOUDFLARE] File cloudflared.exe tidak ditemukan.");
            return;
        }

        isIntentionalRestart = true;
        if (cfTunnelProcess) {
            cfTunnelProcess.removeAllListeners('close');
            cfTunnelProcess.kill();
        }
        
        exec('taskkill /f /im cloudflared.exe', () => {
            isIntentionalRestart = false;
            global.publicTunnelUrl = "";

            const cfgTunnel = safeReadJson(settingsPath, {});
const customToken = (cfgTunnel.global?.cloudflareToken || '').trim();
const args = customToken
    ? ['tunnel', '--no-autoupdate', 'run', '--token', customToken]
    : ['tunnel', '--no-autoupdate', '--url', 'http://localhost:3000'];

            console.log("🌐 [CLOUDFLARE] Membuat URL Webhook Publik Otomatis (Zero-Config)...");
            cfTunnelProcess = spawn(cloudflaredPath, args);

            const extractTunnelUrl = (text) => {
                const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
                if (match && match[0]) {
                    global.publicTunnelUrl = match[0].trim();
                    console.log(`✅ [WEBHOOK SIAP] URL Publik Otomatis: ${global.publicTunnelUrl}/api/payment/universal-webhook`);
                }
            };

            cfTunnelProcess.stdout.on('data', (d) => extractTunnelUrl(d.toString()));
            cfTunnelProcess.stderr.on('data', (d) => extractTunnelUrl(d.toString()));

            cfTunnelProcess.on('close', () => {
                if (!isIntentionalRestart) setTimeout(startCloudflareTunnel, 10000);
            });
        });
    } catch (e) {
        console.error("❌ Error Cloudflare Tunnel:", e.message);
    }
}

expressApp.get('/api/tunnel-info', (req, res) => {
    res.json({
        success: true,
        baseUrl: global.publicTunnelUrl || "",
        webhookUrl: global.publicTunnelUrl ? `${global.publicTunnelUrl}/api/payment/universal-webhook` : ""
    });
});

startCloudflareTunnel();

// Pastikan Cloudflare mati saat aplikasi ditutup
process.on('exit', () => {
    if (cfTunnelProcess) cfTunnelProcess.kill();
    exec('taskkill /f /im cloudflared.exe', () => {});
});
// =======================================================
// API MATIKAN SISTEM DARI UI (FORCE QUIT)
// =======================================================
expressApp.post('/api/shutdown-system', (req, res) => {
    tutupJendelaQrDisplay();
    res.json({ success: true, message: "Mematikan sistem..." });
    
    setTimeout(() => {
        console.log("🛑 Mematikan sistem secara paksa...");
        
        // Coba bersihkan background (jika nyangkut, akan dilewati)
        try { 
            if (typeof matikanSistem === 'function') matikanSistem(); 
        } catch(e) {}
        
        // JURUS PAMUNGKAS: Langsung bunuh proses Node.js & Electron!
        setTimeout(() => {
            const { app } = require('electron');
            app.exit(0); // Paksa tutup jendela Windows tanpa basa-basi
            process.exit(0); // Bunuh proses backend di RAM
        }, 1000);
        
    }, 500);
});
// =======================================================
// 🛡️ [POIN 1, 2, & 4 PROFESIONAL] HARDWARE WATCHDOG & MJPEG STREAM
// =======================================================

// 1. Endpoint MJPEG Streaming Murni (Untuk Live View Super Mulus Tanpa Delay)
expressApp.get('/liveview-stream.mjpg', (req, res) => {
    res.writeHead(200, {
        'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Connection': 'keep-alive',
        'Pragma': 'no-cache'
    });
    const streamTimer = setInterval(() => {
        if (latestLvBuffer) {
            res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${latestLvBuffer.length}\r\n\r\n`);
            res.write(latestLvBuffer);
            res.write('\r\n');
        }
    }, 45);
    req.on('close', () => clearInterval(streamTimer));
});

// 2. Watchdog Otomatis Kamera Canon (AMAN - TIDAK MENABRAK SAAT LIVE VIEW JALAN)
let isWatchdogBusy = false;
setInterval(() => {
    // JANGAN ganggu USB kamera jika Live View (lvInterval) sedang aktif agar EDSDK.dll tidak crash/force close!
    if (isWatchdogBusy || lvInterval !== null) return;
    isWatchdogBusy = true;
    try {
        const cfg = safeReadJson(settingsPath, {});
       const engine1 = (cfg?.global?.cameraEngine || 'canon').toLowerCase();
        const engine2 = (cfg?.global?.cameraEngine2 || '').toLowerCase();
        const usesCanon = (engine1 === 'canon') || (cfg?.global?.dualCameraEnabled === true && engine2 === 'canon');

        if (usesCanon) {
            if (!activeCamera && !canonUsingDccFallback) {
                const perluReinit = canonNeedsReinit;
                canonNeedsReinit = false; // Re-init cukup 1x setelah putus, jangan tiap 5 detik
                const berhasil = hubungkanKamera(perluReinit);
                if (berhasil) {
                    console.log("🔌 [WATCHDOG] Kamera Canon tersambung kembali secara otomatis!");
                    io.emit('camera-watchdog-status', { connected: true });
                    if (wasLvActiveBeforeDisconnect) {
                        wasLvActiveBeforeDisconnect = false;
                        setTimeout(() => startLiveView(), 400);
                    }
                } else {
                    io.emit('camera-watchdog-status', { connected: false });
                }
            } else {
                io.emit('camera-watchdog-status', { connected: true });
            }
        }
    } catch (e) {}
    isWatchdogBusy = false;
}, 5000);

// 3. Penahan Anti-Force Close jika WebContents / Renderer mengalami gangguan memori
electronApp.on('render-process-gone', (event, webContents, details) => {
    console.warn('⚠️ [ANTI-FORCE CLOSE] Renderer mengalami gangguan, memuat ulang halaman dengan aman:', details.reason);
    try { webContents.reload(); } catch (e) {}
});
// =======================================================
// 📌 INFO VERSI APLIKASI & DAFTAR PEMBARUAN FITUR (EDIT DI SINI TIAP UPDATE)
// =======================================================
const APP_CHANGELOG = [
    {
        title: "Editor Posisi QR Drive per Template & Kelola Template Cepat",
        desc: "Tempelkan QR Google Drive langsung di kertas foto dengan posisi drag & resize, warna, latar transparan, dan opasitas per template (Upload & Edit), serta tombol 1-klik Tampilkan/Sembunyikan Semua Template."
    },
    {
        title: "Gallery Manager Baru, Bulk Upload 1 Folder & Riwayat QR",
        desc: "Akses cepat Galeri dari Event Manager, filter Hasil/RAW/GIF, tombol QR & Kirim WA ulang di tiap foto, bulk upload beberapa foto ke 1 folder Drive yang sama, serta menu Riwayat QR lengkap dengan pembersih data."
    },
    {
        title: "Anti Lupa Scan QR & Tombol Hubungi Admin di Layar Idle",
        desc: "Pop-up pengaman di tombol Selesai & Keluar, tombol QR Foto Terakhir, serta tombol Hubungi Admin (QR WhatsApp + pesan otomatis) bergaya netral agar menyatu dengan tema custom."
    },
    {
        title: "Auto-Print 1 Lembar & Proteksi Cetak Extra Berbayar",
        desc: "Opsi cetak otomatis 1 lembar di akhir sesi, kunci anti klik ganda pada event berbayar, serta input jumlah lembar ekstra otomatis dengan tagihan QRIS."
    },
    {
        title: "Peningkatan Stabilitas Sistem, Kamera Canon & Bot WhatsApp",
        desc: "Optimalisasi memori anti force-close, anti-sleep & auto-reconnect USB kamera Canon, serta pembaruan mesin Bot WhatsApp agar lebih stabil di tengah event."
    }
];

expressApp.get('/api/app-info', (req, res) => {
    res.json({
        success: true,
        version: electronApp.getVersion(),
        changelog: APP_CHANGELOG
    });
});
// =======================================================
// 12. AKTIVASI EXPRESS SERVER LOKAL (PORT 3000)
// =======================================================
server.listen(3000, '0.0.0.0', () => {
    console.log("🚀 Server Photobooth Lacasaphoto siap dieksekusi di Port 3000!");
});
electronApp.on('child-process-gone', (event, details) => {
    tulisLogCrash('CHILD_PROCESS_GONE', `${details.type} - ${details.reason}`);
});
process.on('uncaughtException', (err) => {
    console.error('❌ [ANTI-CRASH] Uncaught Exception ditahan:', err.message);
    tulisLogCrash('UNCAUGHT_EXCEPTION', err.stack || err.message);
});
process.on('unhandledRejection', (reason) => {
    const msg = reason?.stack || String(reason);
    console.error('⚠️ [ANTI-CRASH] Unhandled Rejection ditahan:', msg);
    tulisLogCrash('UNHANDLED_REJECTION', msg);
});
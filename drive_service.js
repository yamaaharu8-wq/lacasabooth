const { google } = require('googleapis');
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

function cleanDriveFolderId(rawInput) {
    if (!rawInput || typeof rawInput !== 'string') return "";
    let str = rawInput.trim();
    const matchFolder = str.match(/\/folders\/([a-zA-Z0-9_-]+)/);
    if (matchFolder && matchFolder[1]) return matchFolder[1];
    const matchId = str.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    if (matchId && matchId[1]) return matchId[1];
    return str.split('?')[0].split('/')[0].trim();
}

function escapeDriveQueryString(val) {
    return String(val).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function getAuthenticatedDriveClient() {
    const userDataPath = app.getPath('userData');
    const credPath = path.join(userDataPath, 'oauth_credentials.json');
    const tokenPath = path.join(userDataPath, 'token.json');

    if (!fs.existsSync(credPath) || !fs.existsSync(tokenPath)) {
        throw new Error("Akun Google Drive belum terhubung. Silakan Login G-Drive di Dashboard.");
    }

    const creds = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    const keys = creds.installed || creds.web;
    const redirectUri = (keys.redirect_uris && keys.redirect_uris[0])
        ? keys.redirect_uris[0]
        : 'http://localhost:3000/api/auth-google-callback';

    const oauth2Client = new google.auth.OAuth2(keys.client_id, keys.client_secret, redirectUri);
    const savedToken = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
    oauth2Client.setCredentials(savedToken);

    // Simpan otomatis jika access_token diperbarui oleh Google
    oauth2Client.on('tokens', (newTokens) => {
        try {
            const currentDiskToken = fs.existsSync(tokenPath)
                ? JSON.parse(fs.readFileSync(tokenPath, 'utf8'))
                : savedToken;
            const merged = {
                ...currentDiskToken,
                ...newTokens,
                refresh_token: newTokens.refresh_token || currentDiskToken.refresh_token
            };
            fs.writeFileSync(tokenPath, JSON.stringify(merged, null, 2), 'utf8');
        } catch (tokErr) {
            console.warn("⚠️ [DRIVE] Gagal menyimpan token baru:", tokErr.message);
        }
    });

    return google.drive({ version: 'v3', auth: oauth2Client });
}

// Membuat folder baru langsung dari aplikasi (100% kompatibel dengan scope aman drive.file)
async function createDriveFolder(folderName = 'Lacasabooth_Photos', parentId = null) {
    const drive = getAuthenticatedDriveClient();
    const requestBody = {
        name: folderName.trim() || 'Lacasabooth_Photos',
        mimeType: 'application/vnd.google-apps.folder'
    };
    const cleanParent = cleanDriveFolderId(parentId);
    if (cleanParent) requestBody.parents = [cleanParent];

    const folder = await drive.files.create({
        requestBody,
        fields: 'id, name, webViewLink',
        supportsAllDrives: true
    });

    const folderId = folder.data.id;
    const folderLink = folder.data.webViewLink || `https://drive.google.com/drive/folders/${folderId}`;

    // Otomatis buka akses "Siapa saja yang memiliki link dapat melihat" agar QR bisa di-scan tamu
    try {
        await drive.permissions.create({
            fileId: folderId,
            requestBody: { role: 'reader', type: 'anyone' },
            supportsAllDrives: true
        });
    } catch (permErr) {
        console.log(`[DRIVE] Izin folder mewarisi parent:`, permErr.message);
    }

    return { id: folderId, name: folder.data.name, link: folderLink };
}

async function uploadToDrive(filePath, folderName, rawParentId) {
    let parentId = cleanDriveFolderId(rawParentId);
    const drive = getAuthenticatedDriveClient();

    // Jika PC klien baru belum punya Folder ID, otomatis buatkan folder root 'Lacasabooth_Photos'
    if (!parentId || parentId === ".") {
        const autoRoot = await createDriveFolder('Lacasabooth_Photos');
        parentId = autoRoot.id;
        console.log(`📁 [DRIVE] Folder root otomatis dibuat untuk PC baru: ${parentId}`);
    }

    console.log(`\n[DRIVE] Memulai upload: ${path.basename(filePath)} | Parent ID: "${parentId}"`);

    try {
        let targetFolderId = parentId;
        let folderLink = `https://drive.google.com/drive/folders/${parentId}`;

        if (folderName && typeof folderName === 'string' && folderName.trim() !== "" && folderName !== '__DIRECT_ROOT__') {
            const safeName = escapeDriveQueryString(folderName.trim());
            const safeParentId = escapeDriveQueryString(parentId);
            const res = await drive.files.list({
                q: `mimeType='application/vnd.google-apps.folder' and name='${safeName}' and '${safeParentId}' in parents and trashed=false`,
                fields: 'files(id, webViewLink)',
                spaces: 'drive',
                supportsAllDrives: true,
                includeItemsFromAllDrives: true
            });

            if (res.data.files && res.data.files.length > 0) {
                targetFolderId = res.data.files[0].id;
                folderLink = res.data.files[0].webViewLink || `https://drive.google.com/drive/folders/${targetFolderId}`;
            } else {
                const sub = await createDriveFolder(folderName.trim(), parentId);
                targetFolderId = sub.id;
                folderLink = sub.link;
            }
        }

        const fileName = path.basename(filePath);
        let fileMimeType = 'image/jpeg';
        if (fileName.toLowerCase().endsWith('.gif')) fileMimeType = 'image/gif';
        else if (fileName.toLowerCase().endsWith('.mp4')) fileMimeType = 'video/mp4';
        else if (fileName.toLowerCase().endsWith('.png')) fileMimeType = 'image/png';

        await drive.files.create({
            requestBody: {
                name: fileName,
                parents: [targetFolderId]
            },
            media: {
                mimeType: fileMimeType,
                body: fs.createReadStream(filePath)
            },
            fields: 'id',
            supportsAllDrives: true
        });

        console.log(`✅ [DRIVE SUKSES] Terupload: ${fileName} -> ${folderLink}`);
        return folderLink;
    } catch (error) {
        console.error(`❌ [DRIVE ERROR] Gagal upload ${path.basename(filePath)}:`, error.message);
        throw error;
    }
}

module.exports = { uploadToDrive, createDriveFolder };
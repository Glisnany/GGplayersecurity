const express = require('express');
const cors = require('cors');
const path = require('path');
const { Readable } = require('stream');

const app = express();
const PORT = process.env.PORT || 10000;

const STORE_TEST_USER = 'gg-store';

const TEST_M3U = `#EXTM3U

#EXTINF:-1 tvg-id="big_buck_bunny" tvg-name="Big Buck Bunny" group-title="Filmes de Teste", Big Buck Bunny (HLS)
https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8

#EXTINF:-1 tvg-id="tears_of_steel" tvg-name="Tears of Steel" group-title="Filmes de Teste", Tears of Steel (HLS)
https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8

#EXTINF:-1 tvg-id="apple_bipbop" tvg-name="Apple Test HLS" group-title="Testes de Transmissão", Apple Advanced Stream (BipBop)
https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_16x9/bipbop_16x9_variant.m3u8

#EXTINF:-1 tvg-id="oceans_mp4" tvg-name="Oceans Video" group-title="Vídeos MP4", VideoJS Oceans Demo (MP4)
https://vjs.zencdn.net/v/oceans.mp4
`;

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.disable('etag');

function sendMsxJson(res, payload) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.status(200).send(JSON.stringify(payload));
}

app.get('/msx/start.json', (req, res) => {
    return sendMsxJson(res, {
        name: 'GG Player',
        version: '1.0.0',
        parameter: 'menu:https://gg-stream-proxy.onrender.com/msx/menu.json'
    });
});

app.get('/msx/menu.json', (req, res) => {
    return sendMsxJson(res, {
        name: 'GG Player',
        headline: 'GG Player',
        version: '1.0.0',
        menu: [
            {
                label: 'Abrir GG Player',
                action: 'link:https://gg-stream-proxy.onrender.com/'
            }
        ]
    });
});

app.use(express.static(__dirname, { index: false }));

function handleStoreAuth(req, res) {
    const rawUser = (req.body?.usuario ?? req.body?.username ?? req.query?.usuario ?? req.query?.username ?? '').toString().trim();
    const rawPass = (req.body?.senha ?? req.body?.password ?? req.query?.senha ?? req.query?.password ?? '').toString();

    if (rawUser === STORE_TEST_USER && rawPass === '') {
        const protocol = req.headers['x-forwarded-proto'] || req.protocol;
        const host = req.get('host');
        const playlistUrl = `${protocol}://${host}/store-playlist.m3u`;

        return res.json({
            ok: true,
            mode: 'store_test',
            user: STORE_TEST_USER,
            expiration: 'Teste',
            playlistUrl,
            m3u: TEST_M3U
        });
    }

    return res.status(401).json({ ok: false, error: 'Credenciais inválidas para modo de teste.' });
}

app.post('/api/store-login', handleStoreAuth);
app.get('/api/store-login', handleStoreAuth);

function sendTestM3u(req, res) {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.send(TEST_M3U);
}

app.get('/store-playlist.m3u', sendTestM3u);
app.get('/playlist.m3u', sendTestM3u);

app.get('/proxy', async (req, res) => {
    const targetUrl = req.query.url;
    if (!targetUrl) return res.status(400).send('URL ausente.');

    let parsedTarget;
    try {
        parsedTarget = new URL(targetUrl);
        if (!['http:', 'https:'].includes(parsedTarget.protocol)) {
            return res.status(400).send('Protocolo não suportado.');
        }
    } catch {
        return res.status(400).send('URL inválida.');
    }

    try {
        const protocol = req.headers['x-forwarded-proto'] || req.protocol;
        const host = req.get('host');
        const proxyBase = `${protocol}://${host}/proxy?url=`;

        const upstreamHeaders = {
            'User-Agent': 'VLC/3.0.18 LibVLC/3.0.18',
            'Accept': '*/*'
        };

        if (req.headers.range) {
            upstreamHeaders['Range'] = req.headers.range;
        }

        const upstreamRes = await fetch(parsedTarget.toString(), {
            headers: upstreamHeaders,
            redirect: 'follow'
        });

        res.status(upstreamRes.status);

        const finalUrl = upstreamRes.url || parsedTarget.toString();
        const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();

        if (contentType.includes('mpegurl') || targetUrl.toLowerCase().includes('.m3u8') || finalUrl.toLowerCase().includes('.m3u8')) {
            const manifest = await upstreamRes.text();
            const baseUrl = new URL(finalUrl);

            const modified = manifest.split('\n').map(line => {
                const trimmed = line.trim();
                if (!trimmed) return line;

                if (trimmed.startsWith('#EXT-X-KEY:') && trimmed.includes('URI="')) {
                    return trimmed.replace(/URI="([^"]+)"/, (m, uri) => {
                        const abs = new URL(uri, baseUrl).toString();
                        return `URI="${proxyBase}${encodeURIComponent(abs)}"`;
                    });
                }

                if (trimmed.startsWith('#')) return line;

                const absLine = new URL(trimmed, baseUrl).toString();
                return `${proxyBase}${encodeURIComponent(absLine)}`;
            }).join('\n');

            res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            return res.send(modified);
        }

        ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach(h => {
            const val = upstreamRes.headers.get(h);
            if (val) res.setHeader(h, val);
        });

        if (!upstreamRes.headers.get('accept-ranges')) {
            res.setHeader('Accept-Ranges', 'bytes');
        }

        if (targetUrl.includes('.ts') || finalUrl.includes('.ts')) {
            res.setHeader('Content-Type', 'video/mp2t');
            res.setHeader('Cache-Control', 'public, max-age=3600');
        }

        if (upstreamRes.body) {
            const nodeStream = Readable.fromWeb(upstreamRes.body);
            nodeStream.on('error', () => {});
            nodeStream.pipe(res);
        } else {
            const arrayBuffer = await upstreamRes.arrayBuffer();
            res.send(Buffer.from(arrayBuffer));
        }

    } catch (err) {
        if (!res.headersSent) {
            res.status(502).json({ error: 'Falha no upstream', message: err.message });
        }
    }
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.use((req, res) => {
    if (req.path.startsWith('/msx/')) {
        return res.status(404).json({ error: 'MSX endpoint not found' });
    }
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
    console.log(`GG Player rodando com HTTPS na porta ${PORT}`);
});

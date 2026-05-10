# Rally Freaks - Discord Activity Worker

Projeto pronto para servir a UI `rally-freaks-app` dentro de Discord Activity, sem Vite/Webpack/build tool.

## Estrutura

```txt
worker.js                         # Cloudflare Worker: rotas, proxy, logs, sessões
wrangler.toml                     # Config do Worker
public/activity/index.html        # UI embeddada
public/activity/app.js            # JS vanilla + Discord SDK + hls.js
public/activity/styles.css        # CSS da UI
public/activity/assets/*          # Logo, hero, favicon, referência
public/sdk/index.mjs              # Entry do Discord Embedded App SDK sem build
```

## Rotas principais

### Static UI

- `GET /activity`
- `GET /activity/app.js`
- `GET /activity/styles.css`
- `GET /activity/assets/*`
- `GET /sdk/index.mjs`

O Worker define `content-type`, `cache-control`, CSP e headers de segurança.

### Discord/session/canais

- `GET /activity/session?guildId=...&voiceChannelId=...`
- `GET /activity/channels?url=https%3A%2F%2F...%2Flista.m3u`
- `GET /proxy?url=https%3A%2F%2F...%2Fstream.m3u8`
- `POST /activity/log`
- `GET /activity/logs`
- `POST /admin/session`

## Configuração rápida

1. Edita `wrangler.toml` e coloca:

```toml
[vars]
DISCORD_CLIENT_ID = "O_CLIENT_ID_DA_TUA_APP"
CHANNELS_URL = "https://teu-dominio/lista.m3u"
ALLOWED_UPSTREAM_HOSTS = "teu-dominio.com,cdn.teu-dominio.com"
```

2. Instala e arranca localmente:

```bash
npm install
npm run dev
```

3. Abre:

```txt
http://localhost:8787/activity?guildId=747515275166875688&voiceChannelId=747515275166875688
```

## Criar/atualizar sessão pelo endpoint admin

Guarda o token admin no Worker:

```bash
wrangler secret put ADMIN_TOKEN
```

Depois faz POST:

```bash
curl -X POST "https://TEU_WORKER.workers.dev/admin/session" \
  -H "authorization: Bearer O_TEU_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "guildId":"747515275166875688",
    "voiceChannelId":"747515275166875688",
    "channelsUrl":"https://teu-dominio/lista.m3u",
    "activeChannelName":"RTP 1 PT"
  }'
```

Sem KV, essa sessão fica só em memória do isolate. Para produção, cria KV e liga `SESSION_KV` no `wrangler.toml`.

## HLS no Discord iframe

A UI não faz `video.src = playlist.m3u8` diretamente.

Ela usa:

```js
hls.loadSource('/proxy?url=...');
hls.attachMedia(video);
```

Ao trocar canal, a instância anterior é destruída com `hls.destroy()`.

O fallback nativo só é usado quando o browser declara suporte HLS nativo.

## Proxy robusto

`/proxy` faz:

- CORS permissivo
- passthrough de `range`
- passthrough de `content-range`, `content-length`, `content-type`, `accept-ranges`
- rewrite de manifests HLS `.m3u8` para `/proxy?url=...`
- rewrite de `#EXT-X-KEY URI="..."` e `#EXT-X-MAP URI="..."`
- erro JSON explícito `upstream_error` quando upstream falha
- logs com URL sanitizada + status upstream

## Segurança

- `ADMIN_TOKEN` fica só no Worker, nunca no frontend.
- `guildId` e `voiceChannelId` são validados como snowflakes.
- URLs só aceitam `http`/`https`.
- Hosts privados/localhost são bloqueados para reduzir SSRF.
- Em produção, define `ALLOWED_UPSTREAM_HOSTS`.
- Logs sanitizam query params como `token`, `key`, `auth`, `signature`, `password`, `secret`.

## Discord Embedded App SDK

O HTML carrega `/activity/app.js`, que importa:

```js
import { DiscordSDK } from '/sdk/index.mjs';
```

O ficheiro `/sdk/index.mjs` reexporta o pacote via CDN para evitar build tool. Para produção 100% offline/CDN-free, substitui esse ficheiro por uma cópia vendorizada do `@discord/embedded-app-sdk`.

## Diagnóstico na UI

A UI mostra:

- `Discord SDK: ready/erro`
- `Sessão: carregada/não encontrada`
- `Lista vazia`
- `Stream: manifesto OK`
- `Erro de stream upstream`
- canal atual + timestamp de update

## Notas finais

Testa dentro do Discord real, não só no browser. O browser solto não replica todas as restrições do iframe da Activity.

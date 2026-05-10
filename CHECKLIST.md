# Checklist de integração Discord Activity

- [ ] Definir `DISCORD_CLIENT_ID` no `wrangler.toml`.
- [ ] Configurar `CHANNELS_URL` ou usar `POST /admin/session`.
- [ ] Definir `ALLOWED_UPSTREAM_HOSTS` em produção.
- [ ] Criar `ADMIN_TOKEN` com `wrangler secret put ADMIN_TOKEN`.
- [ ] Criar KV `SESSION_KV` para sessões persistentes.
- [ ] Criar KV `LOGS_KV` para logs persistentes.
- [ ] Testar `/activity/session?guildId=...&voiceChannelId=...`.
- [ ] Testar `/activity/channels?url=...lista.m3u`.
- [ ] Testar `/activity/channels?url=...master.m3u8`.
- [ ] Testar `/proxy?url=...stream.m3u8`.
- [ ] Testar troca de canal e confirmar `hls.destroy()` no console.
- [ ] Testar no Discord real.

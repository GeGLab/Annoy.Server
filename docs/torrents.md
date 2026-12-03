# Torrent rooms

Members share `.torrent` files and magnet links in rooms of type `torrent`. annoy-server reads what they describe: size, files, hashes, trackers, seeders and leechers. **It never downloads the content.**

## What the torrent network sees

**Trackers and peers see this server's outgoing IP address.** Each room has a level (`torrentNetwork`), which only the room's creator and the server owner change:

- `full` (default): tracker scrapes, plus the DHT and peers to read the metadata of magnet links.
- `trackers`: tracker scrapes only; magnet links have no file list.
- `off`: no contact; only what is in the `.torrent` or the magnet link.

Set **one** of these in the host's `.env` to send that traffic another way. If it goes down, torrent rooms stop asking; they never use the real address.

- `ANNOY_TORRENT_PROXY=socks5://user:password@host:port`. Without UDP support in the proxy, `udp://` trackers and the DHT get no answer.
- `ANNOY_TORRENT_INTERFACE=wg0`: a VPN interface (Linux), as seen where the server runs; in Docker, inside the container.

Names are then resolved by DNS over HTTPS (1.1.1.1) through the same way. Only public addresses are contacted, and ports of mail, shell and file transfer services are refused.

Seeders and leechers are read every 30 minutes. A magnet link whose tracker address looks like it has a passkey is never taken to the DHT or to peers, so it has no file list. Its trackers, and those of private torrents, are still scraped with that address.

## Permissions

`VIEW_TORRENTS`: without it the room is not listed. `ADD_TORRENTS`: publish. @everyone has both by default, also in existing servers. Authors delete their own torrents; administrators delete any.

## Routes

- `GET /api/channels/:id/torrents?q&sort=recent|name|size|seeders&limit&offset`
- `POST /api/channels/:id/torrents`: JSON `{ magnet, description, confirmPrivate }`, or multipart with the file. 409 `torrent_private` until `confirmPrivate`; 409 `conflict` for a torrent already in the room.
- `GET /api/channels/:id/torrents/:torrentId/files?offset`, `GET …/:torrentId/file`, `DELETE …/:torrentId`

Limits: 10 MB per `.torrent`, 20 additions per user per minute, 5000 torrents per room. The gateway sends `TORRENTS_UPDATE`, and READY announces `instance.torrents`.

Validation: `npm run typecheck`, `node --import tsx --test tests/torrents.test.ts`.

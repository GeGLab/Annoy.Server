# Reports of files and torrents

Members report a file of a files room or a torrent of a torrent room: `POST /channels/:id/reports` with a reason (`copyright`, `malware`, `illegal`, `other`) and optional details (up to 500 characters). Each person reports an item once.

- After `threshold` different people report it (5 by default), the item is hidden from everyone except the room's moderators (`MANAGE_MESSAGES`): it leaves the lists, and its file, file list and `.torrent` answer 404.
- Moderators see the reported items of their rooms, with who reported, why and when: `GET /servers/:id/reports`. They keep an item (its reports go and it shows again) or remove it (the file or torrent is deleted): `POST /servers/:id/reports/resolve`.
- Whoever has `MANAGE_SERVER` sets the threshold, from 1 to 100: `PUT /servers/:id/reports/threshold`.
- The instance owner reviews reports in the server dashboard, which acts as each community's owner.

Reports of items that no longer exist are deleted.

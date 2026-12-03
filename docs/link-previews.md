# Link previews

annoy-server reads the links of channel messages and returns cards with cover, site, title and description. DMs are not involved: the apps make those cards.

**The linked site sees this server's outgoing IP address.** Only public addresses are read: http/https on the default ports, no IP literals or local names, each name resolved once with every answer public, the connection pinned to that address, and up to 4 redirects checked the same way. No cookies, 8 seconds per read.

- `GET /api/channels/:id/messages/:messageId/previews?country=BR` returns up to 3 cards (`LinkPreview[]`), for new and old messages. `country` picks the price region of shops.
- `DELETE` on the same path removes the cards for everyone. Author or MANAGE_MESSAGES. Sends `MESSAGE_UPDATE` with `previewsOff: true`.
- `POST /api/channels/:id/link-preview` with `{ url, country? }` returns `{ preview }` for the text being written. Needs SEND_MESSAGES.
- `POST /api/channels/:id/messages` accepts `previewsOff: true`: the message never gets cards.
- `GET /api/link-previews/<id>.webp` serves the stored covers and icons.

Cards are kept for 24 hours (1 hour when the site gave nothing) and pruned after 7 days; pictures are re-encoded as WebP in `<data>/link-previews/`. Limits: 6 reads at once, 120 uncached links per user per minute. The database gains `messages.previews_off` and the `link_previews` table on startup.

READY announces `linkPreviews`.

Validation: `npm run typecheck`, `node --import tsx --test tests/link-previews.test.ts`.

Steam profiles also read the profile's XML, `GetProfileItemsEquipped` and the mini profile, all public and without a key; a Steam profile card may have `frame` and `background` pictures.

# Store images

Made by `bash clients/chrome/scripts/store-images.sh` from the built extension: real captures of
Cupola in Chromium at 1280×800 (device scale 1, light, reduced motion) against a throwaway host on
fixture data (a `recipe-box` Project, a computer named "Studio", and a hand-written agent turn
played by the replay agent: `clients/chrome/tests/store/store_transcript.ndjson`). No owner data,
no model. Rerun the script after a visible change; it fails if any size or format is wrong.

| File | Store field | Size | What it shows |
| --- | --- | --- | --- |
| `screenshot-1-chat-and-diff.png` | Screenshot 1 | 1280×800 | A finished chat beside the diff of the agent's change |
| `screenshot-2-chat.png` | Screenshot 2 | 1280×800 | The chat with the chat list |
| `screenshot-3-newtab.png` | Screenshot 3 | 1280×800 | The new tab page: start a chat, recent chats |
| `screenshot-4-pairing.png` | Screenshot 4 | 1280×800 | Pairing: the code to type on the computer |
| `promo-small-440x280.png` | Small promo tile | 440×280 | Icon, name and one line, in the app's typeface (Inter) |
| `icon-128.png` | Store icon | 128×128 | `clients/chrome/extension/icons/icon-128.png`, unchanged: 96×96 artwork in 16 px of transparent padding |

Screenshots and the tile are 24-bit PNG without alpha, as the Store requires.

The icon follows the Store's guidance (96×96 artwork inside 16 px of transparent padding), as the
extension's own 128 px icon does (`clients/chrome/extension/icons/make-icons.sh`); the toolbar sizes
stay full bleed.

Limits: the chat list shows the replay agent's single turn. The promo tile was captured with the
earlier full-bleed icon; rerun this script to redraw it with the padded one.

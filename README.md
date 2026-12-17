# Ring PRO on hand: live 3D preview

An interactive 3D preview of a gold Ring PRO on a raised hand. Drag to turn it, scroll or pinch to zoom, arrow keys also turn.

It is a static page: `index.html`, `viewer.js`, three.js in `vendor/`, and the model, surroundings and baked light in `assets/`.
The skin's light is baked offline for every 2.5 degrees of turn (144 angles; phones load every second one) and cross-faded while turning; the ring is a live mirror.

To run it locally, serve this folder with any static file server and open it in a browser, for example:

```bash
python3 -m http.server 8947
```

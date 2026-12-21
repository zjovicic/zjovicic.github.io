# Tabletop Drums

Drum on your table and hear a drum kit. A static page with no libraries and no build step: upload the folder to GitHub Pages and it works.

- `engine.js`: finds hits in the microphone signal, decides which drum each one is, and plays it on the audio thread
- `drums.js`: generates every drum sound in code, and turns recordings into WAV files
- `app.js`, `index.html`, `style.css`: the page
- `tests/test.js`: plays simulated table hits through the engine (`node tests/test.js`); not needed on the website

Microphone access needs `https://` (GitHub Pages has it) or `localhost`.

# Yoink

Remove image backgrounds entirely in your browser.

Images never leave your device. The only external download is the model files
(about 100 MB, from `staticimgly.com`), which the browser fetches on first use.

## Features

- Add a PNG, JPG or WebP by dropping, choosing or pasting it
- Runs on WebGPU where available, otherwise on the CPU
- Roughly highlight leftovers or missing parts, and it finds their edges
- Compare before and after with a slider
- Keep the background transparent, or replace it with a colour or image
- Download a PNG at the original dimensions

## Develop

```sh
npm install
npm run dev
```

`npm run build` type-checks and builds to `dist`.

## Test

The tests drive an installed copy of Microsoft Edge. Pass `--channel chrome` to
use Chrome.

```sh
npm run build
npm run preview            # leave running in another terminal
npm test                   # uses a small stand-in for the model
npm test -- --device gpu
npm test -- --real --image photo.jpg   # downloads and uses the real model
```

## Privacy

`vercel.json` sets a Content Security Policy that only lets the page connect to
its own site and the model host. The tests check that every request is a GET
with no body.

## Licence

[AGPL-3.0](LICENSE). Background removal is by
[@imgly/background-removal](https://github.com/imgly/background-removal-js),
also AGPL. Touch-up uses
[SlimSAM](https://github.com/czg1225/SlimSAM), Apache 2.0, served from this site.

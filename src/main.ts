import { Brush, type Mode } from './brush';
import { compose, FriendlyError, loadImage, resize, type LoadedImage } from './image';
import { cancel, Cancelled, remove } from './remover';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const drop = $('drop');
const work = $('work');
const stage = $('stage');
const after = $('after');
const errorBox = $('error');
const fileInput = $<HTMLInputElement>('file');
const slider = $<HTMLInputElement>('slider');
const color = $<HTMLInputElement>('color');
const bgFile = $<HTMLInputElement>('bgFile');
const bgPick = $<HTMLButtonElement>('bgPick');
const before = $<HTMLImageElement>('before');
const canvas = $<HTMLCanvasElement>('cutout');
const ring = $('ring');
const size = $<HTMLInputElement>('size');
const outSize = $<HTMLSelectElement>('outSize');
const undo = $<HTMLButtonElement>('undo');
const smart = $<HTMLInputElement>('smart');
const brush = new Brush(canvas, $<HTMLCanvasElement>('highlight'), {
  change: () => (undo.disabled = !brush.edited),
  thinking(busy) {
    stage.classList.toggle('thinking', busy);
    undo.disabled = busy || !brush.edited;
    $<HTMLButtonElement>('done').disabled = busy;
    showHint(busy);
  },
  nothing: () =>
    ($('hint').textContent =
      "Nothing changed, because that only touched the edge of something bigger. Cover more of what you mean, or untick “Find the edges for me” to paint exactly."),
  error: showError,
});
const download = $<HTMLButtonElement>('download');

type State = 'empty' | 'ready' | 'working' | 'done';
let state: State = 'empty';
let image: LoadedImage | undefined;
let backdrop: LoadedImage | undefined;
let cutout: Blob | undefined;

function show(next: State) {
  state = next;
  document.body.classList.toggle('active', next !== 'empty');
  drop.hidden = next !== 'empty';
  work.hidden = next === 'empty';
  $('ready').hidden = next !== 'ready';
  $('progress').hidden = next !== 'working';
  const done = next === 'done';
  for (const id of ['result', 'after', 'handle', 'slider', 'labels']) $(id).hidden = !done;
  stage.classList.toggle('compare', done);
  setEditing(false);
}

function showHint(busy = false) {
  const erase = brush.mode === 'erase';
  $('hint').textContent = busy
    ? 'Finding the edges…'
    : brush.smart
      ? `Roughly highlight what to ${erase ? 'remove' : 'bring back'}. Yoink finds where it ends.`
      : `Paint exactly what to ${erase ? 'remove' : 'bring back'}.`;
}

function setEditing(on: boolean) {
  stage.classList.toggle('editing', on);
  $('tools').hidden = !on;
  $('result').hidden = on || state !== 'done';
  $('highlight').hidden = !on;
  showHint();
  if (on && brush.smart) brush.prepare();
  ring.hidden = true;
  for (const id of ['handle', 'slider', 'labels']) $(id).hidden = on || state !== 'done';
}

function showError(error: unknown) {
  if (!(error instanceof FriendlyError)) console.error(error);
  errorBox.textContent =
    error instanceof FriendlyError ? error.message : 'Something went wrong. Please try again.';
  errorBox.hidden = false;
  errorBox.scrollIntoView({ block: 'nearest' });
}

function clearResult() {
  brush.clear();
  undo.disabled = true;
  cutout = undefined;
}

async function useFile(file: File | null | undefined) {
  if (!file || state === 'working') return;
  errorBox.hidden = true;
  try {
    const next = await loadImage(file);
    clearResult();
    if (image) URL.revokeObjectURL(image.url);
    image = next;
    before.src = next.url;
    stage.style.aspectRatio = `${next.width} / ${next.height}`;
    stage.style.width = `min(100%, ${next.width}px, calc(65vh * ${next.width / next.height}))`;
    show('ready');
    $('yoink').focus({ preventScroll: true });
  } catch (error) {
    showError(error);
  }
}

function startOver() {
  clearResult();
  if (image) URL.revokeObjectURL(image.url);
  image = undefined;
  before.removeAttribute('src');
  errorBox.hidden = true;
  show('empty');
  $('pick').focus({ preventScroll: true });
}

async function yoink() {
  if (!image || state !== 'ready') return;
  errorBox.hidden = true;
  show('working');
  try {
    const result = await remove(image.file, ({ text, percent }) => {
      if ($('stepText').textContent !== text) $('stepText').textContent = text;
      $('percent').textContent = `${Math.round(percent)}%`;
      $<HTMLProgressElement>('bar').value = percent;
    });
    cutout = result.cutout;
    await brush.load(image.file, cutout);
    const larger = canvas.width > image.width;
    $('sizeChoice').hidden = !larger;
    outSize.options[0].text = `Large, ${canvas.width} × ${canvas.height}`;
    outSize.options[1].text = `Original, ${image.width} × ${image.height}`;
    outSize.value = 'large';
    $('meta').textContent =
      `${image.width} × ${image.height} pixels, done on your ${result.device === 'gpu' ? 'graphics card' : 'processor'}`;
    setSplit(50);
    updateBackground();
    show('done');
    download.focus({ preventScroll: true });
  } catch (error) {
    show('ready');
    if (!(error instanceof Cancelled)) showError(error);
  }
}

function setSplit(value: number) {
  slider.value = String(value);
  stage.style.setProperty('--split', `${value}%`);
}

const background = () =>
  document.querySelector<HTMLInputElement>('input[name="bg"]:checked')!.value;

function updateBackground() {
  const kind = background();
  color.hidden = kind !== 'color';
  bgPick.hidden = kind !== 'image';
  after.style.backgroundColor = kind === 'color' ? color.value : '';
  after.style.backgroundImage = kind === 'image' && backdrop ? `url("${backdrop.url}")` : '';
}

async function save() {
  if (!cutout || !image) return;
  errorBox.hidden = true;
  download.disabled = true;
  try {
    const kind = background();
    const current = brush.edited ? await brush.toBlob() : cutout;
    let png = current;
    if (kind === 'color') png = await compose(current, color.value);
    if (kind === 'image') {
      if (!backdrop) throw new FriendlyError('Choose a background image first.');
      png = await compose(current, backdrop.file);
    }
    if (canvas.width > image.width && outSize.value === 'original') {
      png = await resize(png, image.width, image.height);
    }
    const link = document.createElement('a');
    link.href = URL.createObjectURL(png);
    link.download = `${image.name}-yoinked.png`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  } catch (error) {
    showError(error);
  } finally {
    download.disabled = false;
  }
}

$('pick').onclick = $('change').onclick = () => fileInput.click();
$('yoink').onclick = yoink;
$('cancel').onclick = cancel;
$('again').onclick = startOver;
download.onclick = save;
slider.oninput = () => setSplit(Number(slider.value));
color.oninput = updateBackground;
$('edit').onclick = () => {
  setEditing(true);
  $('done').focus({ preventScroll: true });
};
$('done').onclick = () => {
  setEditing(false);
  $('edit').focus({ preventScroll: true });
};
addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'z' && stage.classList.contains('editing')) {
    event.preventDefault();
    brush.undo();
  }
});
undo.onclick = () => brush.undo();
smart.onchange = () => {
  brush.smart = smart.checked;
  if (brush.smart) brush.prepare();
  showHint();
};
size.oninput = () => (brush.size = Number(size.value));
document.querySelectorAll<HTMLInputElement>('input[name="brush"]').forEach((radio) => {
  radio.onchange = () => {
    brush.mode = radio.value as Mode;
    showHint();
  };
});

// A ring shows the brush's size and position.
canvas.addEventListener('pointermove', (event) => {
  if (!stage.classList.contains('editing')) return;
  const box = stage.getBoundingClientRect();
  ring.hidden = false;
  ring.style.left = `${event.clientX - box.left}px`;
  ring.style.top = `${event.clientY - box.top}px`;
  ring.style.width = ring.style.height = `${brush.size}px`;
});
canvas.addEventListener('pointerleave', () => (ring.hidden = true));
bgPick.onclick = () => bgFile.click();

fileInput.onchange = () => {
  void useFile(fileInput.files?.[0]);
  fileInput.value = '';
};

document.querySelectorAll<HTMLInputElement>('input[name="bg"]').forEach((radio) => {
  radio.onchange = () => {
    updateBackground();
    if (radio.value === 'image' && !backdrop) bgFile.click();
  };
});

bgFile.onchange = async () => {
  const file = bgFile.files?.[0];
  bgFile.value = '';
  if (!file) return;
  errorBox.hidden = true;
  try {
    const next = await loadImage(file);
    if (backdrop) URL.revokeObjectURL(backdrop.url);
    backdrop = next;
    updateBackground();
  } catch (error) {
    showError(error);
  }
};

// Drag and drop works anywhere on the page.
let depth = 0;
addEventListener('dragenter', (event) => {
  event.preventDefault();
  depth++;
  document.body.classList.add('dragging');
});
addEventListener('dragleave', () => {
  if (--depth <= 0) endDrag();
});
addEventListener('dragover', (event) => event.preventDefault());
addEventListener('drop', (event) => {
  event.preventDefault();
  endDrag();
  void useFile(event.dataTransfer?.files[0]);
});
function endDrag() {
  depth = 0;
  document.body.classList.remove('dragging');
}

addEventListener('paste', (event) => {
  const file = event.clipboardData?.files[0];
  if (file) {
    event.preventDefault();
    void useFile(file);
  }
});

// Focus moves to the next button by itself. Only outline it for keyboard users.
addEventListener('pointerdown', () => document.body.classList.add('pointer'), true);
addEventListener('keydown', () => document.body.classList.remove('pointer'), true);

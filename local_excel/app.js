const ROWS = 300;
const COLS = 40;
const ROW_HEIGHT = 24;
const HEADER_HEIGHT = 25;
const ROW_HEADER_WIDTH = 50;
const DEFAULT_COL_WIDTH = 108;

const canvas = document.querySelector('#spreadsheet-canvas');
const scroller = document.querySelector('#canvas-scroller');
const editor = document.querySelector('#cell-editor');
const formulaInput = document.querySelector('#formula-input');
const nameBox = document.querySelector('#name-box');
const selectionSummary = document.querySelector('#selection-summary');
const formulaStatus = document.querySelector('#formula-status');
const ctx = canvas.getContext('2d');

const columnWidths = Array(COLS).fill(DEFAULT_COL_WIDTH);
const rawCells = new Map();
const cellStyles = new Map();
let selected = { startRow: 0, startCol: 0, endRow: 0, endCol: 0 };
let editing = false;
let dragging = false;
let undoStack = [];
let redoStack = [];

const initialRows = Array.from({ length: ROWS }, () => Array(COLS).fill(null));
const initialData = [
  ['Quarterly marketing budget', 'Q1', 'Q2', 'Q3', 'Q4', 'Annual total'],
  ['Paid search', 12000, 14000, 16000, 19000, '=SUM(B2:E2)'],
  ['Social media', 6500, 7200, 8800, 10500, '=SUM(B3:E3)'],
  ['Content & SEO', 8000, 8500, 9000, 10000, '=SUM(B4:E4)'],
  ['Events', 15000, 0, 22000, 12000, '=SUM(B5:E5)'],
  ['Tools & software', 3200, 3200, 3400, 3400, '=SUM(B6:E6)'],
  ['Total spend', '=SUM(B2:B6)', '=SUM(C2:C6)', '=SUM(D2:D6)', '=SUM(E2:E6)', '=SUM(F2:F6)'],
  [],
  ['Performance snapshot', 'Q1', 'Q2', 'Q3', 'Q4'],
  ['Qualified leads', 220, 275, 319, 380],
  ['Cost per lead', '=B7/B10', '=C7/C10', '=D7/D10', '=E7/E10'],
];

initialData.forEach((row, rowIndex) => row.forEach((value, colIndex) => {
  if (value !== undefined && value !== null && value !== '') rawCells.set(key(rowIndex, colIndex), value);
}));

if (typeof window.HyperFormula === 'undefined') {
  throw new Error('HyperFormula did not load. Run npm install before starting the spreadsheet.');
}

const engine = window.HyperFormula.buildFromArray(initialRows, {
  licenseKey: 'gpl-v3',
  precisionRounding: 10,
  useColumnIndex: true,
});
initialData.forEach((row, rowIndex) => row.forEach((value, colIndex) => {
  if (value !== undefined && value !== null && value !== '') engine.setCellContents({ sheet: 0, row: rowIndex, col: colIndex }, value);
}));

// A restrained default style creates an Excel-like starter workbook without hiding formula behavior.
for (let c = 0; c < 6; c += 1) {
  cellStyles.set(key(0, c), { fill: '#e7f2eb', bold: true, color: '#1c4d33' });
  cellStyles.set(key(8, c), { fill: '#e7f2eb', bold: true, color: '#1c4d33' });
  cellStyles.set(key(6, c), { fill: '#edf7f0', bold: true });
}
for (let c = 1; c < 6; c += 1) cellStyles.set(key(10, c), { format: 'currency' });

function key(row, col) { return `${row}:${col}`; }
function normalizeSelection() {
  return {
    top: Math.min(selected.startRow, selected.endRow),
    bottom: Math.max(selected.startRow, selected.endRow),
    left: Math.min(selected.startCol, selected.endCol),
    right: Math.max(selected.startCol, selected.endCol),
  };
}
function columnName(index) {
  let output = '';
  let value = index + 1;
  while (value > 0) { const remainder = (value - 1) % 26; output = String.fromCharCode(65 + remainder) + output; value = Math.floor((value - 1) / 26); }
  return output;
}
function address(row, col) { return `${columnName(col)}${row + 1}`; }
function getColumnX(col) { let x = ROW_HEADER_WIDTH; for (let i = 0; i < col; i += 1) x += columnWidths[i]; return x; }
function cellRect(row, col) { return { x: getColumnX(col), y: HEADER_HEIGHT + row * ROW_HEIGHT, width: columnWidths[col], height: ROW_HEIGHT }; }
function cellAt(pointX, pointY) {
  if (pointX < ROW_HEADER_WIDTH || pointY < HEADER_HEIGHT) return null;
  const row = Math.floor((pointY - HEADER_HEIGHT) / ROW_HEIGHT);
  let col = 0; let x = ROW_HEADER_WIDTH;
  while (col < COLS && pointX >= x + columnWidths[col]) { x += columnWidths[col]; col += 1; }
  return row >= 0 && row < ROWS && col < COLS ? { row, col } : null;
}
function toDisplay(value, style = {}) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    if (style.format === 'currency') return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(value);
    if (style.format === 'percent') return new Intl.NumberFormat('en-IN', { style: 'percent', maximumFractionDigits: 1 }).format(value);
    return Number.isInteger(value) ? value.toLocaleString('en-IN') : Number(value.toFixed(2)).toLocaleString('en-IN');
  }
  if (typeof value === 'object' && value.value) return value.value;
  return String(value);
}
function getComputed(row, col) { return engine.getCellValue({ sheet: 0, row, col }); }
function rawAt(row, col) { return rawCells.get(key(row, col)) ?? ''; }
function getStyle(row, col) { return cellStyles.get(key(row, col)) || {}; }
function selectionContains(row, col) { const s = normalizeSelection(); return row >= s.top && row <= s.bottom && col >= s.left && col <= s.right; }

function resizeCanvas() {
  const width = ROW_HEADER_WIDTH + columnWidths.reduce((sum, value) => sum + value, 0);
  const height = HEADER_HEIGHT + ROWS * ROW_HEIGHT;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  draw();
}

function draw() {
  const width = ROW_HEADER_WIDTH + columnWidths.reduce((sum, value) => sum + value, 0);
  const height = HEADER_HEIGHT + ROWS * ROW_HEIGHT;
  const viewLeft = scroller.scrollLeft;
  const viewTop = scroller.scrollTop;
  const viewRight = Math.min(width, viewLeft + scroller.clientWidth);
  const viewBottom = Math.min(height, viewTop + scroller.clientHeight);
  const startRow = Math.max(0, Math.floor((viewTop - HEADER_HEIGHT) / ROW_HEIGHT));
  const endRow = Math.min(ROWS - 1, Math.ceil((viewBottom - HEADER_HEIGHT) / ROW_HEIGHT));
  let startCol = 0;
  while (startCol < COLS && getColumnX(startCol + 1) < viewLeft) startCol += 1;
  let endCol = startCol;
  while (endCol < COLS - 1 && getColumnX(endCol + 1) < viewRight) endCol += 1;

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, width, height);
  ctx.font = '13px Calibri, Segoe UI, Arial, sans-serif'; ctx.textBaseline = 'middle';

  for (let r = startRow; r <= endRow; r += 1) {
    for (let c = startCol; c <= endCol; c += 1) {
      const rect = cellRect(r, c);
      const style = getStyle(r, c);
      if (style.fill) { ctx.fillStyle = style.fill; ctx.fillRect(rect.x, rect.y, rect.width, rect.height); }
      if (selectionContains(r, c)) { ctx.fillStyle = 'rgba(26, 115, 232, .10)'; ctx.fillRect(rect.x, rect.y, rect.width, rect.height); }
      const value = toDisplay(getComputed(r, c), style);
      if (value) {
        ctx.save();
        ctx.beginPath(); ctx.rect(rect.x + 5, rect.y + 1, rect.width - 10, rect.height - 2); ctx.clip();
        ctx.font = `${style.italic ? 'italic ' : ''}${style.bold ? '600 ' : ''}13px ${document.querySelector('#font-name').value}, Calibri, sans-serif`;
        ctx.fillStyle = style.color || (typeof getComputed(r, c) === 'object' ? '#c33232' : '#293341');
        ctx.textAlign = style.align || (typeof getComputed(r, c) === 'number' ? 'right' : 'left');
        const textX = ctx.textAlign === 'right' ? rect.x + rect.width - 6 : ctx.textAlign === 'center' ? rect.x + rect.width / 2 : rect.x + 6;
        ctx.fillText(value, textX, rect.y + rect.height / 2 + .5);
        if (style.underline) { const metrics = ctx.measureText(value); const left = ctx.textAlign === 'right' ? textX - metrics.width : ctx.textAlign === 'center' ? textX - metrics.width / 2 : textX; ctx.fillRect(left, rect.y + 17, metrics.width, 1); }
        ctx.restore();
      }
    }
  }

  ctx.strokeStyle = '#e4e8ee'; ctx.lineWidth = 1;
  for (let c = startCol; c <= endCol + 1; c += 1) { const x = getColumnX(c); ctx.beginPath(); ctx.moveTo(x + .5, Math.max(HEADER_HEIGHT, viewTop)); ctx.lineTo(x + .5, viewBottom); ctx.stroke(); }
  for (let r = startRow; r <= endRow + 1; r += 1) { const y = HEADER_HEIGHT + r * ROW_HEIGHT; ctx.beginPath(); ctx.moveTo(Math.max(ROW_HEADER_WIDTH, viewLeft), y + .5); ctx.lineTo(viewRight, y + .5); ctx.stroke(); }

  // Frozen column and row headings are painted last so they remain visible during scroll.
  ctx.fillStyle = '#f7f8fa'; ctx.fillRect(viewLeft, viewTop, viewRight - viewLeft, Math.min(HEADER_HEIGHT, viewBottom - viewTop));
  ctx.fillRect(viewLeft, viewTop, Math.min(ROW_HEADER_WIDTH, viewRight - viewLeft), viewBottom - viewTop);
  ctx.strokeStyle = '#cfd6df';
  ctx.beginPath(); ctx.moveTo(viewLeft, HEADER_HEIGHT + .5); ctx.lineTo(viewRight, HEADER_HEIGHT + .5); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(ROW_HEADER_WIDTH + .5, viewTop); ctx.lineTo(ROW_HEADER_WIDTH + .5, viewBottom); ctx.stroke();
  ctx.font = '600 11px Calibri, Segoe UI, Arial, sans-serif'; ctx.fillStyle = '#667184'; ctx.textAlign = 'center';
  for (let c = startCol; c <= endCol; c += 1) { const x = getColumnX(c); const selectedColumn = normalizeSelection(); if (c >= selectedColumn.left && c <= selectedColumn.right) { ctx.fillStyle = '#e8f2ec'; ctx.fillRect(x + 1, viewTop + 1, columnWidths[c] - 1, HEADER_HEIGHT - 1); ctx.fillStyle = '#176c43'; } else ctx.fillStyle = '#667184'; ctx.fillText(columnName(c), x + columnWidths[c] / 2, viewTop + HEADER_HEIGHT / 2 + .5); }
  for (let r = startRow; r <= endRow; r += 1) { const y = HEADER_HEIGHT + r * ROW_HEIGHT; const s = normalizeSelection(); if (r >= s.top && r <= s.bottom) { ctx.fillStyle = '#e8f2ec'; ctx.fillRect(viewLeft + 1, y + 1, ROW_HEADER_WIDTH - 1, ROW_HEIGHT - 1); ctx.fillStyle = '#176c43'; } else ctx.fillStyle = '#667184'; ctx.fillText(r + 1, viewLeft + ROW_HEADER_WIDTH / 2, y + ROW_HEIGHT / 2 + .5); }
  ctx.strokeStyle = '#d4dbe4'; ctx.beginPath(); ctx.moveTo(viewLeft, viewTop + HEADER_HEIGHT + .5); ctx.lineTo(viewRight, viewTop + HEADER_HEIGHT + .5); ctx.moveTo(viewLeft + ROW_HEADER_WIDTH + .5, viewTop); ctx.lineTo(viewLeft + ROW_HEADER_WIDTH + .5, viewBottom); ctx.stroke();

  const s = normalizeSelection(); const first = cellRect(s.top, s.left); const last = cellRect(s.bottom, s.right);
  ctx.strokeStyle = '#1a73e8'; ctx.lineWidth = 2; ctx.strokeRect(first.x + 1, first.y + 1, last.x + last.width - first.x - 2, last.y + last.height - first.y - 2);
  ctx.fillStyle = '#1a73e8'; ctx.fillRect(last.x + last.width - 3, last.y + last.height - 3, 6, 6);
  updateFormulaUI();
}

function updateFormulaUI() {
  const s = normalizeSelection();
  nameBox.textContent = s.top === s.bottom && s.left === s.right ? address(s.top, s.left) : `${address(s.top, s.left)}:${address(s.bottom, s.right)}`;
  if (!editing) formulaInput.value = rawAt(s.top, s.left);
  selectionSummary.textContent = s.top === s.bottom && s.left === s.right ? 'Ready' : `${(s.bottom - s.top + 1) * (s.right - s.left + 1)} cells selected`;
}
function setSelection(row, col, extend = false) {
  if (extend) { selected.endRow = row; selected.endCol = col; } else { selected = { startRow: row, startCol: col, endRow: row, endCol: col }; }
  draw();
}
function scrollIntoView(row, col) {
  const rect = cellRect(row, col); const pad = 20;
  if (rect.x < scroller.scrollLeft + ROW_HEADER_WIDTH) scroller.scrollLeft = Math.max(0, rect.x - ROW_HEADER_WIDTH - pad);
  else if (rect.x + rect.width > scroller.scrollLeft + scroller.clientWidth) scroller.scrollLeft = rect.x + rect.width - scroller.clientWidth + pad;
  if (rect.y < scroller.scrollTop + HEADER_HEIGHT) scroller.scrollTop = Math.max(0, rect.y - HEADER_HEIGHT - pad);
  else if (rect.y + rect.height > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = rect.y + rect.height - scroller.clientHeight + pad;
}
function commitValue(value, targetRow = selected.startRow, targetCol = selected.startCol, save = true) {
  const oldValue = rawAt(targetRow, targetCol);
  if (oldValue === value) return;
  if (save) { undoStack.push({ row: targetRow, col: targetCol, before: oldValue, after: value }); redoStack = []; }
  const clean = value === '' ? null : value;
  engine.setCellContents({ sheet: 0, row: targetRow, col: targetCol }, clean);
  if (clean === null) rawCells.delete(key(targetRow, targetCol)); else rawCells.set(key(targetRow, targetCol), value);
  formulaStatus.textContent = value.startsWith('=') ? 'Calculated' : 'Updated';
  draw();
}
function startEditing(seed = null) {
  const s = normalizeSelection(); if (s.top !== s.bottom || s.left !== s.right) return;
  const rect = cellRect(s.top, s.left); editing = true;
  editor.value = seed ?? rawAt(s.top, s.left); editor.style.display = 'block'; editor.style.left = `${rect.x}px`; editor.style.top = `${rect.y}px`; editor.style.width = `${rect.width + 1}px`; editor.style.height = `${rect.height + 1}px`; editor.focus(); editor.select();
  formulaInput.value = editor.value; formulaStatus.textContent = 'Editing';
}
function stopEditing(commit = true) {
  if (!editing) return;
  if (commit) commitValue(editor.value);
  editing = false; editor.style.display = 'none'; formulaStatus.textContent = 'Ready'; draw(); scroller.focus();
}
function clipboardText() {
  const s = normalizeSelection(); const rows = [];
  for (let r = s.top; r <= s.bottom; r += 1) { const cols = []; for (let c = s.left; c <= s.right; c += 1) cols.push(rawAt(r, c)); rows.push(cols.join('\t')); }
  return rows.join('\n');
}
async function copySelection() {
  const output = clipboardText();
  try { await navigator.clipboard.writeText(output); formulaStatus.textContent = 'Copied'; } catch { formulaStatus.textContent = 'Copy unavailable'; }
}
function pasteValues(text) {
  const rows = text.replace(/\r/g, '').split('\n').filter((row, index, all) => row !== '' || index < all.length - 1).map(row => row.split('\t'));
  const start = normalizeSelection(); const actions = [];
  rows.forEach((row, rowOffset) => row.forEach((value, colOffset) => {
    const targetRow = start.top + rowOffset; const targetCol = start.left + colOffset;
    if (targetRow < ROWS && targetCol < COLS) { actions.push({ row: targetRow, col: targetCol, before: rawAt(targetRow, targetCol), after: value }); commitValue(value, targetRow, targetCol, false); }
  }));
  if (actions.length) { undoStack.push({ bulk: actions }); redoStack = []; selected.endRow = Math.min(ROWS - 1, start.top + rows.length - 1); selected.endCol = Math.min(COLS - 1, start.left + Math.max(...rows.map(row => row.length)) - 1); draw(); formulaStatus.textContent = `Pasted ${actions.length} cells`; }
}
async function pasteClipboard() { try { pasteValues(await navigator.clipboard.readText()); } catch { formulaStatus.textContent = 'Paste unavailable'; } }
function undo() { const action = undoStack.pop(); if (!action) return; redoStack.push(action); const actions = action.bulk || [action]; actions.forEach(item => commitValue(item.before, item.row, item.col, false)); draw(); formulaStatus.textContent = 'Undone'; }
function redo() { const action = redoStack.pop(); if (!action) return; undoStack.push(action); const actions = action.bulk || [action]; actions.forEach(item => commitValue(item.after, item.row, item.col, false)); draw(); formulaStatus.textContent = 'Redone'; }
function applyFormat(format) {
  const s = normalizeSelection();
  for (let r = s.top; r <= s.bottom; r += 1) for (let c = s.left; c <= s.right; c += 1) {
    const current = { ...getStyle(r, c) };
    if (format === 'bold' || format === 'italic' || format === 'underline') current[format] = !current[format];
    if (format === 'fill') current.fill = current.fill === '#fff3c4' ? undefined : '#fff3c4';
    if (format === 'color') current.color = current.color === '#b82e2e' ? undefined : '#b82e2e';
    if (format === 'align-left') current.align = 'left'; if (format === 'align-center') current.align = 'center'; if (format === 'align-right') current.align = 'right';
    if (format === 'currency') current.format = current.format === 'currency' ? undefined : 'currency'; if (format === 'percent') current.format = current.format === 'percent' ? undefined : 'percent';
    cellStyles.set(key(r, c), current);
  }
  draw();
}

canvas.addEventListener('pointerdown', (event) => { scroller.focus(); const rect = canvas.getBoundingClientRect(); const cell = cellAt(event.clientX - rect.left, event.clientY - rect.top); if (!cell) return; dragging = true; setSelection(cell.row, cell.col, event.shiftKey); canvas.setPointerCapture(event.pointerId); });
canvas.addEventListener('pointermove', (event) => { if (!dragging) return; const rect = canvas.getBoundingClientRect(); const cell = cellAt(event.clientX - rect.left, event.clientY - rect.top); if (cell) setSelection(cell.row, cell.col, true); });
canvas.addEventListener('pointerup', () => { dragging = false; });
canvas.addEventListener('dblclick', () => startEditing());
scroller.addEventListener('scroll', () => draw());
scroller.addEventListener('keydown', async (event) => {
  if (editing) return;
  const s = normalizeSelection(); let row = s.top; let col = s.left; const extend = event.shiftKey;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') { event.preventDefault(); copySelection(); return; }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') { event.preventDefault(); pasteClipboard(); return; }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') { event.preventDefault(); undo(); return; }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y') { event.preventDefault(); redo(); return; }
  if (event.key === 'Enter' || event.key === 'F2') { event.preventDefault(); startEditing(); return; }
  if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); const range = normalizeSelection(); for (let r = range.top; r <= range.bottom; r += 1) for (let c = range.left; c <= range.right; c += 1) commitValue('', r, c); return; }
  if (event.key === 'ArrowUp') row = Math.max(0, row - 1); else if (event.key === 'ArrowDown') row = Math.min(ROWS - 1, row + 1); else if (event.key === 'ArrowLeft') col = Math.max(0, col - 1); else if (event.key === 'ArrowRight') col = Math.min(COLS - 1, col + 1); else if (event.key === 'Tab') { col = event.shiftKey ? Math.max(0, col - 1) : Math.min(COLS - 1, col + 1); } else if (event.key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey) { startEditing(event.key); event.preventDefault(); return; } else return;
  event.preventDefault(); setSelection(row, col, extend); scrollIntoView(row, col); draw();
});
editor.addEventListener('input', () => { formulaInput.value = editor.value; });
editor.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); stopEditing(); setSelection(Math.min(ROWS - 1, selected.startRow + 1), selected.startCol); } else if (event.key === 'Escape') { event.preventDefault(); stopEditing(false); } else if (event.key === 'Tab') { event.preventDefault(); stopEditing(); setSelection(selected.startRow, Math.min(COLS - 1, selected.startCol + (event.shiftKey ? -1 : 1))); } });
editor.addEventListener('blur', () => { if (editing) stopEditing(); });
formulaInput.addEventListener('focus', () => { formulaStatus.textContent = 'Editing'; });
formulaInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') { commitValue(formulaInput.value); formulaInput.blur(); scroller.focus(); } if (event.key === 'Escape') { updateFormulaUI(); formulaInput.blur(); scroller.focus(); } });
document.querySelector('#undo').addEventListener('click', undo); document.querySelector('#redo').addEventListener('click', redo); document.querySelector('#copy-button').addEventListener('click', copySelection); document.querySelector('#paste-button').addEventListener('click', pasteClipboard);
document.querySelectorAll('[data-format]').forEach(button => button.addEventListener('click', () => applyFormat(button.dataset.format)));
document.querySelector('#auto-sum').addEventListener('click', () => {
  const s = normalizeSelection();
  if (s.top === 0) { formulaStatus.textContent = 'Select a cell below data first'; return; }
  commitValue(`=SUM(${address(0, s.left)}:${address(s.top - 1, s.left)})`);
});
document.querySelector('#chart-button').addEventListener('click', () => { formulaStatus.textContent = 'Charts coming soon'; });
document.querySelector('#add-sheet').addEventListener('click', () => { formulaStatus.textContent = 'Additional sheets are coming soon'; });
document.querySelector('#workbook-name').addEventListener('change', (event) => { localStorage.setItem('gridbook-name', event.target.value); formulaStatus.textContent = 'Workbook renamed'; });
const storedName = localStorage.getItem('gridbook-name'); if (storedName) document.querySelector('#workbook-name').value = storedName;
window.addEventListener('resize', resizeCanvas);
resizeCanvas();

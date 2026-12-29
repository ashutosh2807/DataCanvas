# Gridbook

A compact Excel-inspired spreadsheet built with an HTML `<canvas>` grid and [HyperFormula](https://hyperformula.handsontable.com/) for formula evaluation.

## Run it

Install the locally bundled calculation engine and start the supplied server:

```powershell
npm install
npm run serve
```

Then open `http://localhost:5173`.

The page intentionally loads HyperFormula from this project's `node_modules` directory, not a CDN, so the workbook still loads when external scripts are blocked.

## Included interactions

- Canvas-rendered grid with frozen row/column headings and scrollable 300 × 40 sheet
- Click, drag, keyboard navigation, inline editing, and formula bar editing
- Formulas such as `=SUM(B2:E2)` calculated by HyperFormula
- Copy/paste tabular values, undo/redo, and basic cell styling/number formatting

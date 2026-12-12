// A minimal in-memory stand-in for the googleapis Sheets v4 client, covering only the
// methods src/lib/sheets/* actually calls. Lets us test the real merge/append/reseq
// logic without any network access or real Google credentials.

export interface FakeSheet {
  title: string;
  sheetId: number;
  rows: unknown[][]; // rows[0] is the header row, matching real Sheets A1 row 1
}

export function createFakeSheetsClient(initialTabs: Record<string, unknown[][]> = {}) {
  const sheets = new Map<string, FakeSheet>();
  let nextSheetId = 1;
  for (const [title, rows] of Object.entries(initialTabs)) {
    sheets.set(title, { title, sheetId: nextSheetId++, rows: rows.map((r) => [...r]) });
  }

  function parseRange(range: string): { title: string; startRow: number; endRow: number | null; startCol: number; endCol: number | null } {
    const [title, a1] = range.includes("!") ? range.split("!") : [[...sheets.keys()][0], range];
    const m = a1.match(/^([A-Z]+)(\d+)?(?::([A-Z]+)(\d+)?)?$/);
    if (!m) throw new Error(`Unparseable range: ${range}`);
    const colToNum = (c: string) => c.split("").reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0);
    const startCol = colToNum(m[1]);
    const startRow = m[2] ? Number(m[2]) : 1;
    const endCol = m[3] ? colToNum(m[3]) : startCol;
    const endRow = m[4] ? Number(m[4]) : m[3] && !m[4] ? null : startRow;
    return { title, startRow, endRow, startCol, endCol };
  }

  function getSheet(title: string): FakeSheet {
    const s = sheets.get(title);
    if (!s) throw Object.assign(new Error(`Unknown sheet: ${title}`), { code: 400 });
    return s;
  }

  const api = {
    spreadsheets: {
      get: async () => ({
        data: {
          sheets: [...sheets.values()].map((s) => ({ properties: { title: s.title, sheetId: s.sheetId } })),
        },
      }),
      batchUpdate: async ({ requestBody }: { requestBody: { requests: Array<Record<string, unknown>> } }) => {
        for (const req of requestBody.requests) {
          if (req.addSheet) {
            const props = (req.addSheet as { properties: { title: string } }).properties;
            if (!sheets.has(props.title)) {
              sheets.set(props.title, { title: props.title, sheetId: nextSheetId++, rows: [] });
            }
          }
          if (req.deleteDimension) {
            const r = (req.deleteDimension as { range: { sheetId: number; startIndex: number; endIndex: number } }).range;
            const found = [...sheets.values()].find((x) => x.sheetId === r.sheetId);
            if (found) found.rows.splice(r.startIndex, r.endIndex - r.startIndex);
          }
          if (req.deleteRange) {
            // cells of the given columns are removed and the cells below shift up (other columns stay)
            const d = req.deleteRange as { range: { sheetId: number; startRowIndex: number; endRowIndex: number; startColumnIndex: number; endColumnIndex: number } };
            const found = [...sheets.values()].find((x) => x.sheetId === d.range.sheetId);
            if (found) {
              const { startRowIndex: r0, endRowIndex: r1, startColumnIndex: c0, endColumnIndex: c1 } = d.range;
              const n = r1 - r0;
              for (let r = r0; r < found.rows.length; r++) {
                for (let c = c0; c < c1; c++) {
                  const below = found.rows[r + n];
                  found.rows[r][c] = below ? below[c] : undefined;
                }
              }
              while (found.rows.length && found.rows[found.rows.length - 1].every((v) => v === undefined || v === "")) found.rows.pop();
            }
          }
          if (req.updateSheetProperties) {
            const u = req.updateSheetProperties as { properties: { sheetId: number; title: string } };
            const found = [...sheets.values()].find((x) => x.sheetId === u.properties.sheetId);
            if (found) {
              sheets.delete(found.title);
              found.title = u.properties.title;
              sheets.set(found.title, found);
            }
          }
          if (req.updateCells) {
            const sheetId = (req.updateCells as { range: { sheetId: number; startRowIndex: number } }).range.sheetId;
            const found = [...sheets.values()].find((s) => s.sheetId === sheetId);
            if (found) found.rows = found.rows.slice(0, 1); // keep header only, matching GAS "clear from row 2"
          }
        }
        return { data: {} };
      },
      values: {
        get: async ({ range }: { range: string }) => {
          const { title, startRow, endRow, startCol, endCol } = parseRange(range);
          const sheet = getSheet(title);
          const rows = sheet.rows
            .slice(startRow - 1, endRow ?? undefined)
            .map((r) => r.slice(startCol - 1, endCol ?? undefined));
          return { data: { values: rows } };
        },
        batchGet: async ({ ranges }: { ranges: string[] }) => ({
          data: {
            valueRanges: ranges.map((range) => {
              const { title, startRow, endRow, startCol, endCol } = parseRange(range);
              const sheet = getSheet(title);
              const rows = sheet.rows
                .slice(startRow - 1, endRow ?? undefined)
                .map((r) => r.slice(startCol - 1, endCol ?? undefined));
              return { values: rows };
            }),
          },
        }),
        update: async ({ range, requestBody }: { range: string; requestBody: { values: unknown[][] } }) => {
          const { title, startRow, startCol } = parseRange(range);
          const sheet = getSheet(title);
          requestBody.values.forEach((rowVals, rOffset) => {
            const r = startRow - 1 + rOffset;
            while (sheet.rows.length <= r) sheet.rows.push([]);
            rowVals.forEach((v, cOffset) => {
              const c = startCol - 1 + cOffset;
              sheet.rows[r][c] = v;
            });
          });
          return { data: {} };
        },
        batchUpdate: async ({ requestBody }: { requestBody: { data: { range: string; values: unknown[][] }[] } }) => {
          for (const { range, values } of requestBody.data) {
            await api.spreadsheets.values.update({ range, requestBody: { values } });
          }
          return { data: {} };
        },
        append: async ({ range, requestBody }: { range: string; requestBody: { values: unknown[][] } }) => {
          const { title, startRow, startCol, endCol } = parseRange(range);
          const sheet = getSheet(title);
          // Like the real API: the new rows go after the last non-empty row of the TABLE
          // inside the given columns (cells outside those columns don't count).
          let last = startRow - 2;
          sheet.rows.forEach((r, i) => {
            const cells = r.slice(startCol - 1, endCol ?? undefined);
            if (i >= startRow - 1 && cells.some((c) => c !== undefined && c !== "")) last = i;
          });
          const at = Math.max(last + 1, startRow - 1);
          requestBody.values.forEach((row, k) => {
            while (sheet.rows.length <= at + k) sheet.rows.push([]);
            row.forEach((v, c) => (sheet.rows[at + k][startCol - 1 + c] = v));
          });
          return { data: {} };
        },
        clear: async ({ range }: { range: string }) => {
          const { title, startRow, startCol, endCol } = parseRange(range);
          const sheet = getSheet(title);
          if (startCol === 1 && endCol === null) {
            sheet.rows = sheet.rows.slice(0, startRow - 1);
            return { data: {} };
          }
          // like the real API: only the cells inside the range's columns are cleared
          for (let r = startRow - 1; r < sheet.rows.length; r++) {
            const row = sheet.rows[r];
            for (let c = startCol - 1; c < (endCol ?? row.length); c++) row[c] = undefined;
          }
          while (sheet.rows.length > startRow - 1 && sheet.rows[sheet.rows.length - 1].every((v) => v === undefined || v === "")) sheet.rows.pop();
          return { data: {} };
        },
      },
    },
  };

  return { client: api, _sheets: sheets };
}

# BSE fixtures

- `bhavcopy-20261019.csv`: **recorded** 2026-10-20 from
  `https://www.bseindia.com/download/BhavCopy/Equity/BhavCopy_BSE_CM_0_0_0_20261019_F_0000.CSV`,
  filtered to the header + the 20 watchlist codes (CM/BSE/STK rows), CR stripped.
- `ann-500209-recorded-20261020.json`: **recorded** 2026-10-20, `AnnSubCategoryGetData` for 500209,
  2026-10-01..2026-10-20 (Node fetch, honest UA + `Referer: https://www.bseindia.com/`). curl got
  Akamai 403 on the same URL; Node without the Referer got BSE's HTML 404 page.
- `ann-500209-p1.json`, `ann-500209-p2.json`: **hand-built**, same field names as the recorded file,
  to cover pagination (ROWCNT 3 over 2 pages), PDFFLAG=1 (AttachHis) and a row with no attachment.
- `ann-all-p1.json`, `ann-all-p2.json`: **hand-built**, the market-wide form (`strScrip` empty, D31): rows from
  several scrips, ROWCNT 5 over 2 pages, SCRIP_CD as number and as string, one row with no attachment; all rows on 23 Oct, newest first (one IST day per listing).

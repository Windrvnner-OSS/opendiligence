# Comparing the app's own calculation with LibreOffice

1. `make_221.py base.xlsx` and `make_221.py chg.xlsx x` write a workbook without saved results, and the same one with the changed inputs. `make_80.py` does the same for names, tables and text numbers.
2. LibreOffice calculates both into `lo/`. Put `base.xlsx` and `lo/base.xlsx` (as `saved.xlsx`) into the deal folder.
3. Run `tools.ts` with `plan_221.json` or `plan_80.json` as `PLAN`, with its limit for long text raised, and write the output to `out.txt`.
4. `compare.py` prints every figure that differs.

`make_names.py` belongs to #536, `make_sheets.py` to #535, `make_indirect.py` to #523 and `make_hidden.py` to #524.

src=open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/blank.py').read()
src=src.replace("fx={","fx={'XLOOKUP next smaller':'_xlfn.XLOOKUP($A$1,IF(ISBLANK({r}),9.9E+307,{r}),{v},,-1)','XLOOKUP next larger':'_xlfn.XLOOKUP($A$1,IF(ISBLANK({r}),-9.9E+307,{r}),{v},,1)','XMATCH next smaller':'_xlfn.XMATCH($A$1,IF(ISBLANK({r}),9.9E+307,{r}),-1)','XMATCH next larger':'_xlfn.XMATCH($A$1,IF(ISBLANK({r}),-9.9E+307,{r}),1)'}\nold={").replace("W='/tmp","W2='/tmp")
src=src.replace("import openpyxl,io","import openpyxl,io; W='/tmp/claude-0/s/702174507038/scratchpad/lo/drive/run-num'")
exec(src)

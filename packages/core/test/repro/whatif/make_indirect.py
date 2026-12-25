import openpyxl,sys
b=openpyxl.Workbook(); s=b.active; s.title="Summary"
i=b.create_sheet("Inputs"); i["A1"],i["B1"]="Growth",float(sys.argv[2]); i["A2"],i["B2"]="Case","Base"; i["A3"],i["B3"]="Years",3
for n,g in(("Base",0),("Low",-.03)):
    m=b.create_sheet(n); m["A1"]="Year"; m["A2"]="Revenue"; m["A3"]="EBITDA"
    for k,c in enumerate("BCDEF"):
        m[c+"1"]=2025+k; p="ABCDE"[k]
        m[c+"2"]=1000 if not k else f"={p}2*(1+Inputs!$B$1+{g})"; m[c+"3"]=f"={c}2*0.3"
F=[("Revenue 2029, INDIRECT case sheet","=INDIRECT(\"'\"&Inputs!B2&\"'!F2\")"),
("Sum EBITDA, INDIRECT","=SUM(INDIRECT(Inputs!B2&\"!B3:F3\"))"),
("Same, direct","=SUM(Base!B3:F3)"),
("First years, OFFSET","=SUM(OFFSET(Base!B3,0,0,1,Inputs!B3))"),
("Last year, OFFSET","=OFFSET(Base!A3,0,5)"),
("INDEX range","=SUM(Base!B3:INDEX(Base!B3:F3,Inputs!B3))"),
("EV from INDIRECT","=B1*8"),
("CHOOSE sheet","=SUM(CHOOSE(1,Base!B3:F3,Low!B3:F3))"),
("INDIRECT R1C1","=INDIRECT(\"Base!R3C6\",FALSE)"),
("INDIRECT ADDRESS","=INDIRECT(ADDRESS(3,6,1,TRUE,\"Base\"))"),
("SUMIF INDIRECT","=SUMIF(INDIRECT(\"Base!B1:F1\"),\">2027\",INDIRECT(\"Base!B2:F2\"))")]
for r,(n,f) in enumerate(F,1): s.cell(r,1,n); s.cell(r,2,f)
if sys.argv[3]=="last": b.move_sheet("Summary",3)
b.save(sys.argv[1])

exec(open('model.py').read())
for months,rows,ledger,prices in json.loads(os.environ['SIZES']):
    b,n,want=model(months,rows,ledger,prices); s,data,got=libre(b,f'm{n}'); print(f'{n} formulas ({months} months, {rows*months} each of SUMIFS over {ledger} rows, OFFSET, INDEX/MATCH into {prices} rows, circular interest)')
    print(f'  LibreOffice, everything from start to saved file: {s:4.1f} s  {"right" if got and all(near(g,w) for g,w in zip(got,want)) else (got,want)}',flush=True)
    if data:
        _,_,want2=model(months,rows,ledger,prices,rate=0.09)
        for e in ('engine-dev','engine-first'): print(f'  {e}: {ours(e,data,want2)}',flush=True)

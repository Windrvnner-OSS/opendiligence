import sys; NAME=sys.argv[1]; sys.argv=['x',NAME]
s=open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/strong.py').read().replace("exec(s)",""); exec(s)
s=s.replace("lines=[]\n","""from xml.sax.saxutils import escape
T2=D+'template-open-'+NAME; shutil.rmtree(T2,ignore_errors=True); shutil.copytree(D+'template',T2); x=open(T2+'/user/basic/Standard/Scenarios.xba').read(); open(T2+'/user/basic/Standard/Scenarios.xba','w').write(x[:x.index('script:language')]+'script:language=\"StarBasic\">'+escape(open(D+'Iterating.bas').read())+'</script:module>'); W=D+'open-'+NAME
circ=json.loads(subprocess.run([OURS,'--recalculate','xlsx','46382'],input=json.dumps([[],[q(cells[0][0])+'!'+cells[0][1]]]).encode()+b'\\n'+data,capture_output=True).stdout)['circular']
lines=['hold\\t%s\\t%s\\t%r'%(*c.rsplit('!',1),v[c.rsplit('!',1)[0]][c.rsplit('!',1)[1]].value) for c in circ]
""").replace("drive(data,lines,limit=100)","drive(data,lines,limit=100,tpl=T2)").replace("print(f'{n}:","off=[o for o in off if not(isinstance(o[4],str) and isinstance(o[5],str) and o[4].strip()==o[5].strip())]; print(f'{len(circ)} circles opened, {[x for x in a if x.startswith((chr(114)+\"ounds\",\"failed\"))]} {n}:")
exec(s)

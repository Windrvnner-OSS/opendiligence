import sys,re; WAY=sys.argv[1]; sys.argv=['x',sys.argv[2]]
s=open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/strong.py').read().replace("exec(s)",""); exec(s)
# each way gets its own profile and script, so that they can run side by side
bas=open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/Scenarios.bas').read()
if WAY=='all': bas=bas.replace('doc.calculate()','doc.calculateAll()')
if WAY=='twice': bas=bas.replace('doc.calculate()','doc.calculate() : doc.calculateAll() : doc.calculateAll()')
if WAY=='reload': bas=bas.replace('        n = 0\n      End Select','        n = 0\n        doc.close(True)\n        doc = StarDesktop.loadComponentFromURL(ConvertToURL(folder & "/model.xlsx"), "_blank", 0, load())\n        doc.enableAutomaticCalculation(False)\n        doc.IsIterationEnabled = True : doc.IterationCount = 1000 : doc.IterationEpsilon = 1E-9\n      End Select')
if WAY=='reload-all': bas=bas.replace('        n = 0\n      End Select','        n = 0\n        doc.close(True)\n        doc = StarDesktop.loadComponentFromURL(ConvertToURL(folder & "/model.xlsx"), "_blank", 0, load())\n        doc.enableAutomaticCalculation(False)\n        doc.IsIterationEnabled = True : doc.IterationCount = 1000 : doc.IterationEpsilon = 1E-9\n      End Select').replace('doc.calculate()','doc.calculateAll()')
s=s.replace("lines=[]\n","from xml.sax.saxutils import escape\nT2=D+'template-'+WAY; shutil.rmtree(T2,ignore_errors=True); shutil.copytree(D+'template',T2); x=open(T2+'/user/basic/Standard/Scenarios.xba').read(); open(T2+'/user/basic/Standard/Scenarios.xba','w').write(x[:x.index('script:language')]+'script:language=\"StarBasic\">'+escape(bas)+'</script:module>'); W=D+'way-'+WAY\nlines=[]\n").replace("drive(data,lines,limit=100)","drive(data,lines,limit=100,tpl=T2)").replace("print(f'{n}:","off=[o for o in off if not(isinstance(o[4],str) and isinstance(o[5],str) and o[4].strip()==o[5].strip())]; print(f'{WAY:11}{n}:")
s=s.replace("for o in off[:5]","for o in off[:1]")
exec(s)

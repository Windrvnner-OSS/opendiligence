# strip whole parts that a calculation never loads, then see that it still calculates the same
import os,glob,subprocess,time,sys
R='/tmp/claude-0/s/702174507038/scratchpad/lo/small/'
drop='''libsw*lo.so libsd*lo.so libsm*lo.so libdb*lo.so librpt*lo.so libmwaw* libetonyek* libwps* libwpg* libwpd* libstaroffice* libwpft* liblwpft* libmsword* libvba*lo.so libpostgresql* libmysqlc* libldapbe* libvclplug_* libEngine* libcuilo.so libcui.so xpdfimport libclucene* libslideshow* libpcrlo.so libpdfimport* libabw* libe-book* libepubgen* libfreehand* libcdr* libvisio* libmspub* libpagemaker* libqxp* libzmf* libodfgen* librevenge* libmariadb* libfirebird* libbib* libscuilo.so libunopkg* unopkg* senddoc uri-encode oosplash libxmlsecurity* libOGLTrans* libanimcore* libavmedia* libscriptframe.so libpython* pythonscript.py libhelplinker* libpyuno* pyuno* mailmerge.py officehelper.py libwriter* libhwp* libt602* libucpcmis* libucpdav* libucpftp* libucpgio* libscn* libfrm* libsane* libldap* liblber* libgpgme* libassuan* libgpg-error* libcmis* libbluetooth* libsduilo* libgstreamer* libavmediagst*'''.split()
gone=0
for g in drop:
    for f in glob.glob(R+'program/'+g):
        if os.path.isfile(f): gone+=os.path.getsize(f); os.remove(f)
for f in glob.glob(R+'share/fonts/truetype/*'):
    if not os.path.basename(f).startswith(('Liberation','opens___')): gone+=os.path.getsize(f); os.remove(f)
subprocess.run(['rm','-rf',R+'share/xpdfimport',R+'share/Scripts',R+'share/basic/Access2Base',R+'share/basic/ScriptForge',R+'share/basic/SFDatabases',R+'share/basic/SFDocuments',R+'share/basic/SFDialogs',R+'share/basic/SFWidgets',R+'share/basic/SFUnitTests',R+'share/basic/Gimmicks',R+'share/basic/Euro',R+'share/basic/ImportWizard',R+'share/basic/Tutorials'])
print('left',sum(os.path.getsize(os.path.join(d,f)) for d,_,fs in os.walk(R) for f in fs if not os.path.islink(os.path.join(d,f)))//2**20,'MB')

import subprocess,struct,json,sys,hashlib,os
from PIL import Image
def show(engine,f,out,W=900,H=520):
    env=dict(os.environ,VK_ICD_FILENAMES="/usr/share/vulkan/icd.d/lvp_icd.json")
    p=subprocess.Popen([engine,"--stdio"],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,env=env)
    def send(m,b=b""):
        j=json.dumps(m).encode(); p.stdin.write(struct.pack("<II",len(j),len(b))+j+b); p.stdin.flush()
    def recv():
        a,b=struct.unpack("<II",p.stdout.read(8)); return json.loads(p.stdout.read(a)),p.stdout.read(b)
    def until(*t):
        while True:
            m,b=recv()
            if m["type"] in t: return m,b
    send({"type":"open","doc_id":1,"kind":"spreadsheet","cjk_dir":None,"now_serial":46000.0},open(f,"rb").read())
    m,_=until("opened","failed")
    if m["type"]=="failed": print(out,m); return
    send({"type":"layout","doc_id":1,"sheet":0}); l,_=until("layout")
    send({"type":"render_frame","doc_id":1,"sheet":0,"viewport":[0,0,W,H],"ratio":1.0,"pixel_width":W,"pixel_height":H,"ticket":1}); r,b=until("frame","frame_failed")
    p.kill()
    if r["type"]=="frame_failed": print(out,r); return
    Image.frombytes("RGBA",(r["pixel_width"],r["pixel_height"]),b).convert("RGB").save(out+".png"); print(out,"used",l["layout"].get("Ok",l["layout"]).get("used"),hashlib.md5(b).hexdigest())
for e,n in(("./engine-dev","before"),("./engine-new","after")):
    show(e,"sample.xlsx",n+"-normal"); show(e,"sample-noaddr.xlsx",n+"-noaddr")
ims=[Image.open(x+".png") for x in("before-noaddr","after-noaddr")]
o=Image.new("RGB",(900,1050),"red"); o.paste(ims[0],(0,0)); o.paste(ims[1],(0,530)); o.save("viewer.png")

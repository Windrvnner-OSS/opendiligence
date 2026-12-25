exec(open("view.py").read().split("for e,n in")[0])
from PIL import ImageChops
for i in range(3): show("./engine-dev","sample.xlsx",f"rep{i}")
for i in range(2): show("./engine-new","sample.xlsx",f"new{i}")
a=Image.open("rep0.png")
for n in("rep1","rep2","new0","new1","after-normal","after-noaddr"):
    d=ImageChops.difference(a,Image.open(n+".png")); g=d.convert("L"); print(n,"max diff",g.getextrema()[1],"pixels",sum(1 for x in g.getdata() if x), d.getbbox())

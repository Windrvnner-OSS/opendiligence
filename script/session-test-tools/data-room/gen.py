# Synthetic data room. Everything is made up. Fixed seed.
import io, os, random, sys
from multiprocessing import Pool
import numpy as np
from PIL import Image
OUT = sys.argv[1]
base = "the of and to in a for company shall agreement party any or by this with as is be that on revenue customer lease term notice supplier rent annual tenant landlord consent assignment employee pension liability warranty EBITDA margin contract payment interest facility covenant default termination renewal site capacity audit tax claim insurance director share subsidiary".split()
rng0 = random.Random(1)
syl = "ta re mi con pro ver ti on al ment sta ble in ter ope ra cal dis tri bu for ma lo ge ne si ve or".split()
words = base + ["".join(rng0.choices(syl, k=rng0.randint(2, 5))) for _ in range(6000)]
weights = [1 / (i + 3) for i in range(len(words))]
cum = np.cumsum(weights).tolist()
def text(r, n): return " ".join(r.choices(words, cum_weights=cum, k=n)) + f" ref {r.randint(1000, 999999)}."
def photo(r, kb):
    # Noise compresses poorly, so the size is controlled like a photo or scan.
    side = int((kb * 1024 / 0.62) ** .5)
    n = np.random.default_rng(r.randint(0, 1 << 30)).integers(0, 255, (side, side, 3), dtype=np.uint8)
    b = io.BytesIO(); Image.fromarray(n).save(b, "JPEG", quality=30); b.seek(0); return b
def pdf(path, r, pages, wordsper, images=0, kb=0):
    from reportlab.pdfgen import canvas; from reportlab.lib.utils import ImageReader
    c = canvas.Canvas(path, pageCompression=1)
    for p in range(pages):
        if images and p < images: c.drawImage(ImageReader(photo(r, kb)), 40, 60, 500, 300 if wordsper else 700)
        if wordsper:
            t = text(r, wordsper).split(); y = 800
            for i in range(0, len(t), 13): c.setFont("Helvetica", 9); c.drawString(40, y, " ".join(t[i:i + 13])); y -= 12
        c.showPage()
    c.save()
def make(job):
    kind, path, seed = job; r = random.Random(seed); os.makedirs(os.path.dirname(path), exist_ok=True)
    if kind == "contract": pdf(path, r, r.randint(8, 90), 450)
    if kind == "report": pdf(path, r, r.randint(30, 90), 250, images=r.randint(10, 25), kb=r.choice([400, 900, 1500]))
    if kind == "scan": pdf(path, r, r.randint(5, 40), 0, images=99, kb=r.choice([250, 500]))
    if kind == "huge": pdf(path, r, 60, 200, images=60, kb=750)
    if kind == "docx":
        import docx; d = docx.Document()
        for _ in range(r.randint(30, 400)): d.add_paragraph(text(r, r.randint(20, 120)))
        if r.random() < .3: [d.add_picture(photo(r, 400)) for _ in range(3)]
        d.save(path)
    if kind == "pptx":
        import pptx; from pptx.util import Inches; d = pptx.Presentation()
        for s in range(r.randint(10, 60)):
            sl = d.slides.add_slide(d.slide_layouts[1]); sl.shapes.title.text = text(r, 6); sl.placeholders[1].text = text(r, 70)
            if s % 3 == 0: sl.shapes.add_picture(photo(r, r.choice([200, 600])), Inches(5), Inches(2), Inches(3))
        d.save(path)
    if kind in ("xlsx", "model"):
        import openpyxl; w = openpyxl.Workbook(write_only=True)
        sheets, rows, cols = (12, r.choice([1500, 3500]), 24) if kind == "model" else (r.randint(1, 6), r.randint(40, 900), r.randint(6, 16))
        for s in range(sheets):
            ws = w.create_sheet(f"Sheet{s + 1}")
            for i in range(rows): ws.append([text(r, 3)] + [round(r.uniform(-1e6, 1e6), 2) for _ in range(cols - 1)])
        w.save(path)
    if kind == "csv":
        with open(path, "w") as f:
            for i in range(r.randint(200, 20000)): f.write(f"{i},{text(r, 4)},{r.uniform(0, 1e5):.2f}\n")
mix = dict(contract=220, report=50, scan=40, huge=4, docx=110, pptx=40, xlsx=95, model=6, csv=35)
ext = dict(contract="pdf", report="pdf", scan="pdf", huge="pdf", docx="docx", pptx="pptx", xlsx="xlsx", model="xlsx", csv="csv")
folders = ["01 Corporate", "02 Financial", "03 Commercial", "04 Legal/Leases", "04 Legal/Customer contracts", "05 HR", "06 Tax", "07 Property", "08 IT", "09 Insurance"]
jobs = []
for kind, n in mix.items():
    for i in range(n):
        k = len(jobs); jobs.append((kind, f"{OUT}/VDR/{folders[k * 7 % 10]}/{k:04d} {kind}.{ext[kind]}", k))
if __name__ == "__main__":
    jobs.sort(key=lambda j: j[0] not in ("model", "huge"))
    with Pool(3) as p:
        for _ in p.imap_unordered(make, jobs, chunksize=1): pass
    print(len(jobs), "files", sum(os.path.getsize(j[1]) for j in jobs) / 1e6, "MB")

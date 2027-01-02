"""One-off #604 diagnostic. Run from repo root. Never merge this branch."""
import json, os, shutil, subprocess, sys, tempfile, uuid
from pathlib import Path

repo = Path.cwd()
core = repo / "packages/core"
desktop = repo / "packages/desktop"
files = desktop / "features/files/src"
kit = desktop / "crates/opencode-kit/src"

def function(src, signature):
    start = src.index(signature)
    return src[start:src.index("\n}", start)+2]

def resolver(tmp):
    # Compile the actual path-handling functions, without the desktop UI.
    # Inputs are simple relative file links. No generated artifacts or plugin URLs.
    path = (kit / "path.rs").read_text(encoding="utf8")
    links = (files / "links.rs").read_text(encoding="utf8")
    classify = function(links, "pub fn classify(")
    artifact = 'if browser_policy::preview::artifact_link(href, "").is_some()'
    assert artifact in classify
    src = "\n".join([
        "extern crate self as opencode_kit;",
        "mod path {",
        path[path.index("pub const SEPARATORS"):path.index("/// " + chr(96) + "encodeFilePath")],
        path[path.index("pub fn windows("):],
        "}",
        "mod machine_path {", (kit / "machine_path.rs").read_text(encoding="utf8"), "}",
        "mod parse {", (files / "links/parse.rs").read_text(encoding="utf8"), "}",
        "use path::is_absolute; use parse::*;",
        "mod data {",
        function((desktop / "crates/opencode-search/src/file_rank.rs").read_text(encoding="utf8"), "pub fn normalize_path("),
        function((files / "data.rs").read_text(encoding="utf8"), "pub fn relative_path("), "}",
        "#[derive(Debug)]", function(links, "pub enum Link {"),
        classify.replace(artifact, "if false"),
        """
fn main() {
    let a: Vec<_> = std::env::args().collect();
    match classify(&a[2], a.get(3).map(String::as_str).unwrap_or(""), &a[1], "") {
        Link::Inside{path,heading,lines} => {
            if a[2].ends_with("#page=1") { assert_eq!(heading.as_deref(),Some("page=1")); }
            if a[2].ends_with("#L5") { assert_eq!(lines, Some((5,5))); }
            println!("inside|{path}")
        },
        Link::Outside{path,..} => println!("outside|{path}"),
        x => panic!("{x:?}"),
    }
}"""])
    rs = tmp / "resolver.rs"
    rs.write_text(src, encoding="utf8")
    exe = tmp / "resolver.exe"
    subprocess.run(["rustc","--edition=2024","-Awarnings",rs,"-o",exe],cwd=tmp,check=True)
    return exe

probe = """
        const names604 = ["Sample File.pdf", "Slides.pptx"]
        const viewerFiles = yield* FileSystem.Service
        const deals604 = yield* SameDeal.make
        const opened604 = yield* deals604.open(AbsolutePath.make(process.env.OD_ROOT!))
        const root604 = opened604.directory
        const active604 = yield* projects.resolve(root604)
        const openedLocation604 = { directory: root604, project: active604 }
        console.log("OBS project.open",JSON.stringify({request:process.env.OD_ROOT, returned:opened604.directory, bound:location.directory,status:opened604.status}))
        if (root604.toLowerCase() !== location.directory.toLowerCase()) throw new Error("Unexpected project root")
        yield* projects.update({ projectID: active604.id, selection: { files: names604, folders: [] } })
        const chat604 = yield* sessions.create({ location: openedLocation604, model, title: "Citation" })
        const check604 = yield* Citation.make
        const db604 = yield* Database.Service
        const scope604 = yield* Diligence.scopeFor(db604.db, chat604.id)
        console.log("OBS roots", JSON.stringify({opened: process.env.OD_ROOT, session: root604, project: atlas.canonical, selected: scope604?.files}))
        for(const name of names604) {
          const pdf = name.endsWith(".pdf")
          const href = encodeURIComponent(name)+(pdf?"#page=1":"")
          const resolver604 = Bun.spawnSync([process.env.OD_RESOLVER!,root604,href])
          if(resolver604.exitCode) throw new Error(resolver604.stderr.toString())
          const [kind, path604] = resolver604.stdout.toString().trim().split("|")
          const access604 = yield* Effect.promise(async()=>{
            const full = path.resolve(root604,name)
            try {
              const real = await fs604.realpath(full)
              const bytes = (await fs604.readFile(full)).length
              const allowed = await Diligence.resolveRead(scope604!, name, "file").catch(e => e.message)
              return {full,real,bytes,allowed}
            } catch(e) { return {full, error:String(e)} }
          })
          // A plain presentation link also uses this path for the separate Files viewer.
          const viewer604 = path.resolve(root604,path604)
          const exists604 = yield* Effect.promise(()=>fs604.stat(viewer604).then(s=>s.isFile(),()=>false))
          console.log("OBS target", JSON.stringify({name, viewer604, exists604}))
          expect(kind).toBe("inside")
          expect(path604).toBe(name)
          const payload = yield* viewerFiles.read({path:path604})
          const chunks = yield* Stream.runCollect(payload.stream())
          const streamed = Buffer.concat(Array.from(chunks))
          const original = yield* Effect.promise(()=>fs604.readFile(viewer604))
          expect(streamed.equals(original)).toBeTrue()
          console.log("OBS viewer service",name,streamed.length,"bytes identical")
          const direct = yield* check604(chat604.id, {file:name})
          const resolved = yield* check604(chat604.id, {file:path604})
          const page = pdf ? {
            directPage: (yield* check604(chat604.id,{file:name,location:"Page 1"})).status,
            resolvedPage: (yield* check604(chat604.id,{file:path604,location:"Page 1"})).status,
          } : {}
          expect(resolved.status).toBe("available")
          if (pdf) {
            expect(page.resolvedPage).toBe("available")
            expect((yield* check604(chat604.id, {file:path604,location:"Page 9999"})).status).toBe("stale")
          }
          console.log("OBS file",JSON.stringify({href,kind,target:path604,...access604,direct:direct.status,resolved:resolved.status,...page}))
        }
        expect((yield* check604(chat604.id, {file:"Other.pdf"})).status).toBe("unavailable")
        yield* projects.update({projectID: active604.id, selection: {files:["Slides.pptx"],folders:[]}})
        expect((yield* check604(chat604.id,{file:"Sample File.pdf",location:"Page 1"})).status).toBe("unavailable")
        expect((yield* check604(chat604.id,{file:"Slides.pptx"})).status).toBe("available")
        console.log("OBS unselected and revoked files unavailable, missing PDF page stale, selected deck still available")
        return
"""

def run(tmp, exe, mode, directory, fixture):
    home = tmp / mode
    home.mkdir()
    installation = home / "installation.json"
    installation.write_text(json.dumps(dict(id=str(uuid.uuid4()),state="setup")))
    env = dict(os.environ, HOME=str(home), TMPDIR=str(home), TEMP=str(home), TMP=str(home),
               OPENDILIGENCE_INSTALLATION=str(installation), OPENCODE_CLIENT="desktop",
               OPENCODE_FLAGS="network_drives", SCENARIO="north-sessions", OD_ROOT=str(directory),
               OD_RESOLVER=str(exe), OD_CANONICAL="1" if mode.endswith("real") else "")
    p = subprocess.run(["bun","test","--preload",str(core/"test/diligence/preload.ts"),
                        "--timeout","45000",str(fixture)],cwd=core,env=env,capture_output=True,timeout=80)
    print(mode, p.returncode)
    for line in (p.stdout+p.stderr).decode(errors="replace").splitlines():
        if line.startswith("OBS ") or p.returncode: print(line[:800])
    return p.returncode or b"OBS unselected" not in p.stdout

with tempfile.TemporaryDirectory() as temp:
    tmp = Path(temp)
    exe = resolver(tmp)
    project = "//server/share/Atlas"
    for example in ["C:/Deals/Atlas", project, "Z:/Atlas", "/home/deal", "//server/share", r"\\server\share\Atlas"]:
        for link,base in [("Sample%20File.pdf#page=1",""),("Reports/../Sample%20File.pdf",""),("../Sample%20File.pdf#L5","Reports")]:
            out = subprocess.check_output([exe,example,link,base],text=True).strip()
            assert out == "inside|Sample File.pdf", (example,link,out)
    for example, link in [(project,"../Other.pdf"),(project,"%2e%2e%5cOther.pdf"),(project,"//elsewhere/share/Other.pdf"),(project,"file://elsewhere/share/Other.pdf"),(project,"C:/Other.pdf"),("//?/UNC/server/share","Other.pdf"),("//./share","Other.pdf")]:
        out = subprocess.check_output([exe,example,link],text=True).strip()
        assert out.startswith("outside|"), (example,link,out)
    print("OBS 18 inside path and fragment checks, 7 outside path checks passed")
    root = Path(sys.argv[1]) if len(sys.argv)>1 else tmp / "deal"
    root.mkdir(exist_ok=True)
    for source,target in [("pdf/plain.pdf","Sample File.pdf"),("office/deck.pptx","Slides.pptx"),("pdf/plain.pdf","Other.pdf")]:
        shutil.copyfile(core/"test/fixtures"/source,root/target)
    src = (core/"test/diligence/connection.ts").read_text(encoding="utf8")
    anchor = '        const empty = yield* sessions.create({ location, model, title: "Empty" })'
    assert src.count(anchor)==1
    src = src.replace(anchor,probe+anchor).replace('path.join(path.dirname(file), "Atlas")','dir604')
    src = src.replace("      KV.node,", "      FileSystem.node, Global.node, FileAccess.node, Permission.node, AppProcess.node, KV.node,")
    fixture = core/"test/diligence/observe604.ts"
    assert not fixture.exists()
    try:
        fixture.write_text('''
import { FileSystem } from "@opencode/core/filesystem"
import { SameDeal } from "@opencode/core/diligence/same-deal"
import { Citation } from "@opencode/core/diligence/citation"
import { FileAccess } from "@opencode/core/file-access"
import { Permission } from "@opencode/core/permission"
import { AppProcess } from "@opencode/util/process"
import fs604 from "node:fs/promises"
import { FSUtil } from "@opencode/util/fs-util"
const dir604 = process.env.OD_CANONICAL ? await FSUtil.resolveAsync(process.env.OD_ROOT!) : process.env.OD_ROOT!
''' + src,encoding="utf8")
        cases = [("local", root)]
        if len(sys.argv)>2:
            cases.extend([("unc",sys.argv[2]), ("drive-real",sys.argv[3])])
        results = [run(tmp,exe,mode,d,fixture) for mode,d in cases]
        if any(results): sys.exit(1)
    finally:
        fixture.unlink()

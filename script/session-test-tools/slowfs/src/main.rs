// Read-only network drive simulator: slowfs <source> <mount> <megabits/s> <round trip ms> <stats file>
use fuser::*;
use std::{collections::HashMap, ffi::OsStr, fs, io, os::unix::{ffi::OsStrExt, fs::{FileExt, MetadataExt}}, path::PathBuf,
  sync::{Arc, Mutex, atomic::{AtomicU64, Ordering::Relaxed}}, time::{Duration, Instant, UNIX_EPOCH}};
struct Node { path: PathBuf, attr: FileAttr, parent: u64, kids: Vec<(Vec<u8>, u64)> }
struct Link { rtt: Duration, bps: f64, free: Mutex<Instant>, bytes: AtomicU64, reads: AtomicU64, meta: AtomicU64 }
impl Link {
  // One shared line: transfers queue behind each other, round trips overlap.
  fn cross(&self, bytes: usize) {
    let done = { let mut free = self.free.lock().unwrap();
      *free = (*free).max(Instant::now()) + Duration::from_secs_f64(bytes as f64 * 8.0 / self.bps); *free };
    self.bytes.fetch_add(bytes as u64, Relaxed);
    std::thread::sleep((done + self.rtt).saturating_duration_since(Instant::now()));
  }
  fn meta(&self) { self.meta.fetch_add(1, Relaxed); self.cross(300) }
}
struct Fs { nodes: Arc<Vec<Node>>, index: HashMap<(u64, Vec<u8>), u64>, link: Arc<Link> }
// Attributes are trusted for a second, the default of common SMB clients.
const TTL: Duration = Duration::from_secs(1);
fn add(nodes: &mut Vec<Node>, index: &mut HashMap<(u64, Vec<u8>), u64>, path: PathBuf, parent: u64) -> u64 {
  let m = fs::symlink_metadata(&path).unwrap(); let ino = nodes.len() as u64 + 1;
  let mtime = UNIX_EPOCH + Duration::new(m.mtime() as u64, m.mtime_nsec() as u32);
  let attr = FileAttr { ino: INodeNo(ino), size: m.size(), blocks: m.blocks(), atime: mtime, mtime, ctime: mtime, crtime: mtime,
    kind: if m.is_dir() { FileType::Directory } else { FileType::RegularFile }, perm: if m.is_dir() { 0o755 } else { 0o644 },
    nlink: 1, uid: 0, gid: 0, rdev: 0, blksize: 4096, flags: 0 };
  nodes.push(Node { path: path.clone(), attr, parent, kids: vec![] });
  if m.is_dir() { for e in fs::read_dir(&path).unwrap() { let e = e.unwrap(); let name = e.file_name().as_bytes().to_vec();
    let id = add(nodes, index, e.path(), ino); index.insert((ino, name.clone()), id); nodes[ino as usize - 1].kids.push((name, id)); } }
  ino
}
impl Filesystem for Fs {
  fn init(&mut self, _: &Request, c: &mut KernelConfig) -> io::Result<()> {
    let _ = c.add_capabilities(InitFlags::FUSE_ASYNC_READ | InitFlags::FUSE_MAX_PAGES | InitFlags::FUSE_PARALLEL_DIROPS | InitFlags::FUSE_DO_READDIRPLUS);
    let _ = c.set_max_readahead(8 << 20); let _ = c.set_max_background(64); let _ = c.set_max_write(1 << 20); Ok(()) }
  fn lookup(&self, _: &Request, p: INodeNo, name: &OsStr, r: ReplyEntry) {
    let hit = self.index.get(&(p.0, name.as_bytes().to_vec())).map(|i| self.nodes[*i as usize - 1].attr); let l = self.link.clone();
    std::thread::spawn(move || { l.meta(); match hit { Some(a) => r.entry(&TTL, &a, Generation(0)), None => r.error(Errno::ENOENT) } }); }
  fn getattr(&self, _: &Request, i: INodeNo, _: Option<FileHandle>, r: ReplyAttr) {
    let a = self.nodes[i.0 as usize - 1].attr; let l = self.link.clone(); std::thread::spawn(move || { l.meta(); r.attr(&TTL, &a) }); }
  fn open(&self, _: &Request, _: INodeNo, _: OpenFlags, _: bool, r: ReplyOpen) {
    let l = self.link.clone(); std::thread::spawn(move || { l.meta(); r.opened(FileHandle(0), FopenFlags::empty()) }); }
  fn read(&self, _: &Request, i: INodeNo, _: FileHandle, off: u64, size: u32, _: OpenFlags, _: Option<LockOwner>, r: ReplyData) {
    let (n, l) = (self.nodes.clone(), self.link.clone());
    std::thread::spawn(move || { let node = &n[i.0 as usize - 1];
      let mut b = vec![0; (size as u64).min(node.attr.size.saturating_sub(off)) as usize];
      fs::File::open(&node.path).unwrap().read_exact_at(&mut b, off).unwrap(); l.reads.fetch_add(1, Relaxed); l.cross(b.len()); r.data(&b) }); }
  fn readdirplus(&self, _: &Request, i: INodeNo, _: FileHandle, off: u64, mut r: ReplyDirectoryPlus) {
    let (n, l) = (self.nodes.clone(), self.link.clone());
    std::thread::spawn(move || { l.meta(); let d = &n[i.0 as usize - 1];
      let mut all = vec![(b".".to_vec(), i.0), (b"..".to_vec(), d.parent)]; all.extend(d.kids.iter().cloned());
      for (k, (name, id)) in all.iter().enumerate().skip(off as usize) {
        if r.add(k as u64 + 1, OsStr::from_bytes(name), &TTL, &n[*id as usize - 1].attr, Generation(0)) { break } } r.ok() }); }
}
fn main() {
  let a: Vec<String> = std::env::args().collect();
  let link = Arc::new(Link { bps: a[3].parse::<f64>().unwrap() * 1e6, rtt: Duration::from_secs_f64(a[4].parse::<f64>().unwrap() / 1e3),
    free: Mutex::new(Instant::now()), bytes: 0.into(), reads: 0.into(), meta: 0.into() });
  let (mut nodes, mut index) = (vec![], HashMap::new()); add(&mut nodes, &mut index, a[1].clone().into(), 1);
  let (l, out) = (link.clone(), a[5].clone());
  std::thread::spawn(move || loop { fs::write(&out, format!("{{\"bytes\":{},\"reads\":{},\"meta\":{}}}", l.bytes.load(Relaxed), l.reads.load(Relaxed), l.meta.load(Relaxed))).unwrap(); std::thread::sleep(Duration::from_millis(200)); });
  let mut c = Config::default(); c.mount_options = vec![MountOption::RO, MountOption::FSName("slowfs".into())]; c.n_threads = Some(4);
  mount(Fs { nodes: Arc::new(nodes), index, link }, &a[2], &c).unwrap();
}

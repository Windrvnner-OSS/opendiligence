#[path = "cli.rs"] mod cli;
pub mod shell_env { pub fn service_env() -> Vec<(String, String)> { vec![("PATH".into(), "/usr/bin:/bin".into())] } }
use std::{fs, os::unix::fs::PermissionsExt, path::PathBuf, sync::mpsc, thread, time::{Duration, Instant}};
fn service(name: &str, body: &str) -> PathBuf {
    let file = std::env::temp_dir().join(format!("standin-{}-{name}", std::process::id()));
    fs::write(&file, format!("#!/bin/sh\n{body}\n")).unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
    file
}
fn quick(mode: &str, rounds: usize) {
    let cases = [("ok", "echo 'OpenDiligence 0.1.3 linux-x64'", "OpenDiligence 0.1.3 linux-x64"), ("error", "exit 1", "cannot open its installation data")];
    let mut wrong = std::collections::BTreeMap::<String, usize>::new();
    let mut longest = 0f32;
    let ready: Vec<PathBuf> = (0..8).map(|n| service(&format!("ready-{n}"), cases[n % 2].1)).collect();
    for round in 0..rounds {
        let runs: Vec<_> = (0..8).map(|n| {
            let (race, ready) = (mode == "race", ready[n].clone());
            thread::spawn(move || {
                let file = if race { service(&format!("race-{round}-{n}"), cases[n % 2].1) } else { ready };
                let at = Instant::now();
                let got = cli::version(&file);
                let text = match &got { Ok(t) | Err(t) => t.clone() };
                let raw = if text.contains(cases[n % 2].2) { None } else { Some(format!("{text:.60} (start error now: {:?})", std::process::Command::new(&file).output().err())) };
                if race { fs::remove_file(&file).ok(); }
                (raw, at.elapsed().as_secs_f32())
            })
        }).collect();
        for run in runs { let (raw, took) = run.join().unwrap(); longest = longest.max(took); if let Some(raw) = raw { *wrong.entry(raw).or_default() += 1 } }
    }
    println!("{mode}: {} starts, wrong: {wrong:?}, longest {longest:.2} s", rounds * 8);
}
fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() > 2 { return quick(&args[1], args[2].parse().unwrap()) }
    let answer = "echo 'OpenDiligence 0.1.3 linux-x64'";
    // name, stand-in, which call, expected answer (part of it), earliest and latest second
    let cases: Vec<(&str, String, bool, Result<&str, &str>, u64, u64)> = vec![
        ("answers at once", answer.into(), true, Ok("OpenDiligence 0.1.3 linux-x64"), 0, 1),
        ("answers after 15 s", format!("sleep 15; {answer}"), true, Ok("OpenDiligence 0.1.3 linux-x64"), 15, 16),
        ("never answers", "echo $$ > \"$0.pid\"; exec sleep 600".into(), true, Err("did not answer within 30 seconds"), 30, 31),
        ("ends with an error", "exit 1".into(), true, Err("cannot open its installation data"), 0, 1),
        ("is missing", String::new(), true, Err("missing or damaged"), 0, 1),
        ("prints a lot", format!("head -c 300000 /dev/zero | tr '\\0' x; {answer}"), true, Ok("xxxx"), 0, 2),
        ("--installation after 35 s", "sleep 35; echo ready".into(), false, Ok("ready"), 35, 36),
    ];
    let (tx, rx) = mpsc::channel();
    let started = Instant::now();
    let total = cases.len();
    let cases: Vec<_> = cases.into_iter().map(|(name, body, version, want, from, to)| {
        let file = service(&name.replace(' ', "-"), &body);
        if name == "is missing" { fs::remove_file(&file).unwrap(); }
        (name, file, version, want, from, to)
    }).collect();
    for (name, file, version, want, from, to) in cases {
        let tx = tx.clone();
        thread::spawn(move || {
            let at = Instant::now();
            let got = if version { cli::version(&file) } else { cli::installation(&file) };
            let took = at.elapsed().as_secs_f32();
            let right = name == "prints a lot" || match (&got, &want) { (Ok(a), Ok(b)) | (Err(a), Err(b)) => a.contains(b), _ => false };
            let left = fs::read_to_string(format!("{}.pid", file.display())).ok()
                .is_some_and(|pid| fs::metadata(format!("/proc/{}", pid.trim())).is_ok());
            let shown: String = format!("{got:?}").chars().take(90).collect();
            tx.send((name, right && !left && took >= from as f32 && took <= to as f32 + 0.9, took, shown, left)).ok();
        });
    }
    drop(tx);
    let mut done = Vec::new();
    while done.len() < total {
        match rx.recv_timeout(Duration::from_secs(45).saturating_sub(started.elapsed())) {
            Ok((name, ok, took, got, left)) => { println!("{} {name}: {took:.1} s, {got}{}", if ok { "PASS" } else { "FAIL" }, if left { ", still running" } else { "" }); done.push(ok) }
            Err(_) => { println!("FAIL {} case(s) still waiting after 45 s", total - done.len()); break }
        }
    }
    println!("{} of {total} pass", done.iter().filter(|ok| **ok).count());
}

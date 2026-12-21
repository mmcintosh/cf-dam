---
title: "Get it back"
summary: "Writing photos whose files are gone back onto a disk from the archive, each in its own folder: what it costs, and setting up a folder the helper can write."
section: Computers and NAS
order: 2
---

A disk dies, a NAS is stolen, a folder is deleted by mistake. **Get it back** writes those photos back onto a disk from the archive, each file in its folder below the one it was indexed from, checked byte for byte against what was archived.

It's on **Computers and NAS**: press **Get photos back onto a disk**, or **Get the missing ones back** under a helper with missing photos. It needs permission to manage helpers.

Only photos whose file **isn't on the helper now** are written back: photos still there are left alone.

## 1. What to get back

Choose the helper the photos were on. cf-dam shows its folders as a tree, with how many photos in each are missing and how big they are. Tick the folders you want (a ticked folder takes everything inside it), or **Everything this helper had**.

**No longer indexed** lists folders that were removed from the helper's folders. Their photos count as missing even if the files are still on its disk, so they start unticked: tick them only if the files are really gone.

**A folder the helper can't reach** (its disk died, or is only unplugged or asleep) lists all its photos, with a note saying since when it has been out of reach. The helper doesn't count them as missing, in case the disk comes back: if it is only unplugged, connecting it again costs nothing. If it is really lost, tick it like any other folder. Which folders were out of reach is settled when the restore starts: plugging a disk back in afterwards changes nothing in it.

## 2. Where to write them

Choose the helper that writes the files (the same one, or another, for example a Mac with a new disk) and a folder it can write. You can type a new folder name to make inside it, such as `Restored`. The page shows where one folder's photos will go:

- **A ticked folder** keeps its own name, and everything above it is dropped: ticking `/volume1/photo/2014` and writing into `/Volumes/New Disk/Restored` gives `/Volumes/New Disk/Restored/2014/2014-06 Norway/...`.
- **Everything** puts each indexed folder under its own name: `/Volumes/New Disk/Restored/photo/2014/...`.

Two folders with the same name never merge into one: the second takes the name of the parent folder that tells them apart, such as `photo (volume2)` beside `photo` for `/volume1/photo` and `/volume2/photo`. The page shows which folders are renamed. Names differing only in capitals or accents count as the same, as they do on most disks.

The helper must be version 0.2.0 or later: older ones are shown as needing an update. Windows helpers can't write restores yet.

### On a Synology (or another NAS with Docker)

The helper reads your photo folders **read-only**, and it stays that way. To write, it gets one more folder of its own:

1. In **File Station**, make a folder for restores, for example `restore` on volume 1.
2. In **Container Manager**, open the cf-dam project, add this line under `volumes:` (beside the line ending in `:ro`), and build the project again:

   ```yaml
   - /volume1/restore:/restore
   ```

3. The helper finds `/restore` by itself, checks it can write there, and offers it. (Another path inside the container? Set `RESTORE_DIR` to it.)

Restored files and folders are given the owner of the `restore` folder, so your DSM user can move them where they belong.

**Back where they were.** To write the files straight back into the photo folder, mount that folder a second time, writable, as `/restore` (for example `- /volume1/photo:/restore`) and choose `/restore`. Take the line out again when the restore is done, so the photo folders are read-only again.

### On a Mac

The helper offers your Pictures folder and the drives it can see, where it can write. An **external drive** may not be offered at first: macOS asks before a program writes to it. Open **System Settings › Privacy & Security › Files and Folders** (or **Full Disk Access**), find `node` and turn on the drive (or add `node` with **+**), then restart the helper. The helper checks it can write each folder by making and removing a test file.

Choosing the folder a photo folder was in (its parent) puts the files **back where they were**: the page says so.

## 3. Cost and time

Press **See the cost** before anything starts. Each line says how many photos come from where:

| Line | What it is |
| --- | --- |
| **From Cloudflare R2** | Free: R2 doesn't charge for downloads. |
| **From S3** | Standard-IA and Glacier Instant Retrieval charge to read files out: about $0.01 a GB and $0.03 a GB. |
| **Thaw** | Glacier Flexible Retrieval and Deep Archive files must be **thawed** first: Amazon brings a copy back from cold storage for a few days. **Bulk** is cheapest (about $2.50 a TB from Deep Archive, 12 to 48 hours); **Standard** is faster (within 12 hours) and costs about eight times as much. |
| **Keeping the thawed copies** | The thawed copies are billed as normal storage for the days they're kept. cf-dam keeps them long enough to thaw and download everything, with two days to spare. |
| **Downloading from S3** | Amazon charges about $0.09 a GB to download, about $90 a terabyte. It's usually the biggest line. |

The page also says how long thawing takes, and how long downloading takes at the helper's measured speed (from its archiving), or that it depends on your connection when the helper hasn't archived anything yet.

Photos with **no copy in the archive** are counted separately and aren't in the cost: they can't be got back from here.

Prices are Amazon's list prices (us-east-1), in US dollars.

## 4. Start, and watch it

**Get … photos back** starts it. One restore runs at a time on each helper; archiving waits while it runs. The page shows, and updates every 15 seconds:

- how many photos are **thawing**, **ready to download**, **downloading**, **written**, **already there** (the same file was in place), **written beside** another file, **failed** (with the reason), or have **no copy**;
- how much has been written, and until when the thawed copies are kept.

Each file is downloaded beside its final name first, checked against what was archived (or its size, where the archive has no checksum for that copy), given its old modified date, then put in place. If the helper or the NAS restarts, it carries on where it left off.

**Cancel** stops it. Files already written stay, and starting again later skips them.

If the helper can't go on (the folder stopped being writable, the disk is full), the restore **stops** and the page says why. Fix that and start again.

**Thawed copies expired.** If some thawed copies ran out before they were downloaded (a long download, the helper off for days), the page says how many and offers **Thaw again**. That costs again, as the first time, so it only happens when you press it.

## Nothing is ever overwritten

If a file with the same name is already there, the helper compares them. The same file is counted as **already there**. A different file stays as it is, and the restored one is written beside it as `name (restored).NEF`, then `name (restored 2).NEF` and so on. The page lists them.

Two restored photos that would land on one name (`DSC_1234.NEF` and `dsc_1234.nef`, say) are told apart before anything is written: one gets a number, `DSC_1234 (2).NEF`, and the page lists them.

## Restoring into an indexed folder

A file written back at its **old path** on the helper that indexed it is found there by the next scan: the photo is no longer missing, with its keywords and everything else as before.

Anything written **elsewhere inside a folder the helper indexes**, including `(restored)` files, is new to the scan: it shows up as a new photo, a duplicate of one already here. The page warns when the folder you choose is inside an indexed one. Restore somewhere outside, or tidy up with [Duplicates](/help/duplicates) afterwards.

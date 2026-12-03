"""
Train & Export YOLOv8n on Kaggle Dataset: samuelayman/object-detection (35 classes)
-----------------------------------------------------------------------------------
IMPORTANT for Kaggle Notebooks:
  1. Settings -> Accelerator -> GPU T4 x2 (or P100)
  2. Settings -> Internet -> On
  3. Install ONLY ultralytics first (fast, ~10s; avoids pip hanging on tensorflowjs):
       !pip install -q ultralytics
  4. Paste this file into a notebook cell and run it directly (do not run via
     buffered `!python script.py` without `-u`).

After training saves `best.pt`, this script attempts TF.js export to:
    app/models/custom/
"""

import json
import os
import random
import shutil
import sys
from pathlib import Path

import torch
import yaml
from ultralytics import YOLO

# Ensure logs appear immediately in Kaggle/Colab notebooks
os.environ["PYTHONUNBUFFERED"] = "1"

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}
EPOCHS = 15  # Fast (~5-15 min on Kaggle T4 GPU); increase to 30-50 for higher accuracy

# Fallback 35-class list from VisionGuard (samuelayman/object-detection)
DEFAULT_35_CLASSES = [
    "Person", "Chair", "Toothbrush", "Knife", "Bottle", "Cup", "Spoon",
    "Bench", "Refrigerator", "Fork", "Bus", "Toilet", "Bicycle", "Airplane",
    "Truck", "Motorcycles", "Oven", "Dog", "Bed", "Cat", "Traffic Light",
    "Currency", "Face", "Stop Sign", "Car", "Barriers", "Path Holes",
    "Stairs", "Train", "Bin", "Blind Stick", "Men Sign", "Cell Phone",
    "Women Sign", "Tap",
]


def log(msg: str):
    print(msg, flush=True)


def resolve_dataset_root() -> Path:
    """Use attached /kaggle/input dataset if available, else download via kagglehub."""
    kaggle_input = Path("/kaggle/input")
    if kaggle_input.exists():
        subdirs = [p for p in kaggle_input.iterdir() if p.is_dir()]
        if subdirs:
            for d in subdirs:
                if "object-detection" in d.name.lower():
                    return d
            return subdirs[0]

    import kagglehub

    log("Downloading Kaggle dataset: samuelayman/object-detection ...")
    return Path(kagglehub.dataset_download("samuelayman/object-detection"))


def find_existing_yaml(dataset_root: Path) -> Path | None:
    """Return data.yaml if present at top levels of dataset."""
    for name in ("data.yaml", "dataset.yaml"):
        direct = dataset_root / name
        if direct.exists():
            return direct
    for root, dirs, files in os.walk(dataset_root):
        for f in files:
            if f.endswith(".yaml") or f.endswith(".yml"):
                return Path(root) / f
        if len(Path(root).relative_to(dataset_root).parts) >= 2:
            dirs.clear()
    return None


def discover_labels(dataset_root: Path) -> list[str]:
    """Read class names from classes.txt / obj.names / notes.json, or fallback."""
    for root, _, files in os.walk(dataset_root):
        for target in ("classes.txt", "obj.names", "labels.txt"):
            if target in files:
                lines = [
                    ln.strip()
                    for ln in (Path(root) / target).read_text(encoding="utf-8", errors="ignore").splitlines()
                    if ln.strip()
                ]
                if lines:
                    return lines
        if "notes.json" in files:
            try:
                data = json.loads((Path(root) / "notes.json").read_text(encoding="utf-8"))
                cats = data.get("categories", [])
                if cats:
                    cats_sorted = sorted(cats, key=lambda c: int(c.get("id", 0)))
                    return [str(c["name"]) for c in cats_sorted]
            except Exception:
                pass
    return list(DEFAULT_35_CLASSES)


def fast_collect_pairs(dataset_root: Path) -> list[tuple[Path, Path]]:
    """Quickly pair images and YOLO .txt labels in a single os.walk pass."""
    images: dict[tuple[Path, str], Path] = {}
    labels: dict[tuple[Path, str], Path] = {}
    count = 0

    for root_str, _, files in os.walk(dataset_root):
        root_p = Path(root_str)
        for fname in files:
            ext = os.path.splitext(fname)[1].lower()
            stem = os.path.splitext(fname)[0]
            if ext in IMAGE_EXTS:
                images[(root_p, stem)] = root_p / fname
                count += 1
                if count % 2000 == 0:
                    log(f"  Scanned {count} images...")
            elif ext == ".txt" and fname.lower() not in ("classes.txt", "labels.txt", "readme.txt"):
                labels[(root_p, stem)] = root_p / fname

    pairs: list[tuple[Path, Path]] = []
    for (img_dir, stem), img_path in images.items():
        # Case 1: side-by-side .txt in same folder
        lbl_path = labels.get((img_dir, stem))
        if lbl_path is None:
            # Case 2: parallel images/ -> labels/ folder
            parts = list(img_dir.parts)
            for idx in range(len(parts) - 1, -1, -1):
                if parts[idx].lower() == "images":
                    alt_dir = Path(*(parts[:idx] + ["labels"] + parts[idx + 1 :]))
                    lbl_path = labels.get((alt_dir, stem))
                    if lbl_path is not None:
                        break
        if lbl_path is not None:
            pairs.append((img_path, lbl_path))

    return pairs


def safe_link_or_copy(src: Path, dst: Path):
    if dst.exists() or dst.is_symlink():
        dst.unlink()
    try:
        os.symlink(src.resolve(), dst)
    except OSError:
        shutil.copy2(src, dst)


def build_yolo_dataset(dataset_root: Path, work_dir: Path) -> tuple[Path, list[str]]:
    existing_yaml = find_existing_yaml(dataset_root)
    if existing_yaml is not None:
        log(f"Found existing YAML: {existing_yaml}")
        cfg = yaml.safe_load(existing_yaml.read_text(encoding="utf-8"))
        cfg["path"] = str(existing_yaml.parent.resolve())
        names_raw = cfg.get("names", [])
        if isinstance(names_raw, dict):
            labels = [names_raw[k] for k in sorted(names_raw.keys(), key=int)]
        else:
            labels = list(names_raw)
        out_yaml = work_dir / "dataset.yaml"
        out_yaml.write_text(yaml.safe_dump(cfg, sort_keys=False), encoding="utf-8")
        return out_yaml, labels

    log("No data.yaml found — scanning images and YOLO .txt labels...")
    labels = discover_labels(dataset_root)
    pairs = fast_collect_pairs(dataset_root)

    if not pairs:
        raise RuntimeError(
            f"No paired image + .txt YOLO labels found inside {dataset_root}."
        )

    # Scan every label file: a class id beyond the name list would otherwise
    # crash training or silently mislabel detections.
    max_class_id = -1
    for _, lbl in pairs:
        for line in lbl.read_text(encoding="utf-8", errors="ignore").splitlines():
            toks = line.strip().split()
            if toks:
                try:
                    cid = int(float(toks[0]))
                    if cid > max_class_id:
                        max_class_id = cid
                except ValueError:
                    pass
    while len(labels) <= max_class_id:
        labels.append(f"class_{len(labels)}")

    rng = random.Random(42)
    rng.shuffle(pairs)
    split_idx = max(1, int(len(pairs) * 0.85))
    train_pairs = pairs[:split_idx]
    val_pairs = pairs[split_idx:] or pairs[:1]

    yolo_root = work_dir / "yolo_ds"
    if yolo_root.exists():
        shutil.rmtree(yolo_root)

    log(f"Linking {len(train_pairs)} train + {len(val_pairs)} val samples...")
    for split_name, split_pairs in (("train", train_pairs), ("val", val_pairs)):
        img_dir = yolo_root / split_name / "images"
        lbl_dir = yolo_root / split_name / "labels"
        img_dir.mkdir(parents=True, exist_ok=True)
        lbl_dir.mkdir(parents=True, exist_ok=True)

        for i, (img_src, lbl_src) in enumerate(split_pairs):
            stem = f"{i:06d}_{img_src.stem}"
            safe_link_or_copy(img_src, img_dir / f"{stem}{img_src.suffix.lower()}")
            safe_link_or_copy(lbl_src, lbl_dir / f"{stem}.txt")

    cfg = {
        "path": str(yolo_root.resolve()),
        "train": "train/images",
        "val": "val/images",
        "nc": len(labels),
        "names": labels,
    }
    out_yaml = work_dir / "dataset.yaml"
    out_yaml.write_text(yaml.safe_dump(cfg, sort_keys=False), encoding="utf-8")
    log(f"Dataset ready: {len(labels)} classes.")
    return out_yaml, labels


def main():
    has_gpu = torch.cuda.is_available()
    log(f"PyTorch {torch.__version__} | CUDA GPU available: {has_gpu}")
    if has_gpu:
        log(f"GPU device: {torch.cuda.get_device_name(0)}")
    else:
        log("WARNING: No GPU detected! Turn on Settings -> Accelerator -> GPU T4 x2 or training will be very slow.")

    dataset_root = resolve_dataset_root()
    log(f"Dataset root: {dataset_root}")

    work_dir = Path("ml_work")
    work_dir.mkdir(exist_ok=True)
    yaml_path, labels = build_yolo_dataset(dataset_root, work_dir)
    log(f"Classes ({len(labels)}): {labels}")

    log(f"Starting YOLOv8n training for {EPOCHS} epochs...")
    model = YOLO("yolov8n.pt")
    results = model.train(
        data=str(yaml_path),
        epochs=EPOCHS,
        imgsz=640,
        batch=16 if has_gpu else 4,
        workers=2,
        device=0 if has_gpu else "cpu",
        project=str(work_dir),
        name="smartcane_35cls",
    )

    best_weights = Path(results.save_dir) / "weights" / "best.pt"
    log(f"Training complete! Weights saved at: {best_weights}")

    target_dir = Path("app") / "models" / "custom"
    if target_dir.exists():
        shutil.rmtree(target_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(best_weights, target_dir / "best.pt")

    # Take class names from the trained weights so labels.json always matches
    # the model's output channels, whatever the dataset discovery found.
    best_model = YOLO(str(best_weights))
    model_labels = [best_model.names[i] for i in range(len(best_model.names))]
    with open(target_dir / "labels.json", "w", encoding="utf-8") as f:
        json.dump(model_labels, f, indent=2)

    log("Exporting best.pt to ONNX format for browser inference (best.onnx)...")
    export_path = Path(best_model.export(format="onnx", imgsz=640, opset=12))

    if export_path.is_dir():
        for item in export_path.iterdir():
            if item.is_file():
                shutil.copy2(item, target_dir / item.name)
    elif export_path.is_file():
        shutil.copy2(export_path, target_dir / "best.onnx")

    log(f"Done! Custom model (best.onnx) & labels.json saved to {target_dir.resolve()}")


if __name__ == "__main__":
    main()

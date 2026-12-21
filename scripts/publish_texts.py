"""Upload the folder built by export-texts.mjs to the bible.helloao.org audio bucket.

    python3 scripts/publish_texts.py --dry-run              list what would change; needs no credentials
    python3 scripts/publish_texts.py --profile helloao      upload

Credentials come only from the named AWS profile (~/.aws/credentials). Nothing outside
api/c/spurgeon-sermons/languages/ is written, except that --link adds one "languages" field to the
collection's index.json. Texts are sent before the indexes that point to them, and nothing is deleted.
"""

import argparse
import hashlib
import json
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

BUCKET = "free-use-bible-api-audio"
PREFIX = "api/c/spurgeon-sermons"
PUBLIC = f"https://audio.bible.helloao.org/{PREFIX}"
HEADERS = {"ContentType": "application/json; charset=utf-8", "CacheControl": "public, max-age=300"}


def live_etag(path):
    for attempt in range(5):
        try:
            request = urllib.request.Request(f"{PUBLIC}/{path}", method="HEAD", headers={"User-Agent": "spurgeon-publisher/1"})
            with urllib.request.urlopen(request, timeout=30) as response:
                return response.headers["ETag"].strip('"').removeprefix('W/"')
        except urllib.error.HTTPError as error:
            if error.code in (403, 404):  # The bucket answers 403 for a missing object.
                return None
            if error.code < 500 and error.code != 429 or attempt == 4:
                raise
        except OSError:  # Thousands of short requests; a dropped connection now and then is normal.
            if attempt == 4:
                raise
        time.sleep(2 ** attempt)


def order(path):
    """Transcripts, then volume indexes, then language indexes, then the list of languages."""
    return -path.count("/")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("folder", nargs="?", default=str(Path(__file__).parents[1] / ".work" / "s3"), type=Path)
    parser.add_argument("--profile", help="AWS profile that may write to the bucket")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--link", action="store_true", help='also add "languages" to the collection index.json')
    options = parser.parse_args()
    folder = Path(options.folder)
    paths = sorted((path.relative_to(folder).as_posix() for path in folder.glob("languages/**/*.json")), key=lambda path: (order(path), path))
    if "languages/index.json" not in paths:
        raise SystemExit("Run node scripts/export-texts.mjs first.")
    # What was uploaded from here before, so an update does not ask about every object again.
    record_path = folder / "published.json"
    record = json.loads(record_path.read_text()) if record_path.exists() else {}
    digests = {path: hashlib.md5((folder / path).read_bytes()).hexdigest() for path in paths}
    unknown = [path for path in paths if record.get(path) != digests[path]]
    with ThreadPoolExecutor(12) as pool:
        changed = [path for path, etag in zip(unknown, pool.map(live_etag, unknown)) if etag != digests[path]]
    size = sum((folder / path).stat().st_size for path in changed)
    print(f"{len(paths)} files, {len(changed)} new or changed ({size / 1e6:.1f} MB)")
    if options.dry_run:
        for path in changed[:10]:
            print(f"  {PREFIX}/{path}")
        return
    if not options.profile:
        raise SystemExit("Name the AWS profile to use with --profile, or try --dry-run.")
    import boto3
    from botocore.config import Config
    s3 = boto3.Session(profile_name=options.profile).client("s3", region_name="us-east-2", config=Config(max_pool_connections=24))

    def upload(path):
        s3.put_object(Bucket=BUCKET, Key=f"{PREFIX}/{path}", Body=(folder / path).read_bytes(), **HEADERS)
        record[path] = digests[path]

    try:
        for level in sorted({order(path) for path in changed}):
            with ThreadPoolExecutor(24) as pool:
                list(pool.map(upload, [path for path in changed if order(path) == level]))
    finally:
        record_path.write_text(json.dumps(record))
    print(f"Uploaded {len(changed)} files.")
    if options.link:
        current = s3.get_object(Bucket=BUCKET, Key=f"{PREFIX}/index.json")
        index = json.loads(current["Body"].read())
        if index.get("languages") != "languages/index.json":
            index["languages"] = "languages/index.json"
            body = (json.dumps(index, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
            # IfMatch refuses the write if somebody else changed the index in the meantime.
            s3.put_object(Bucket=BUCKET, Key=f"{PREFIX}/index.json", Body=body, IfMatch=current["ETag"], **HEADERS)
            print("Linked the languages from the collection index.")


if __name__ == "__main__":
    main()

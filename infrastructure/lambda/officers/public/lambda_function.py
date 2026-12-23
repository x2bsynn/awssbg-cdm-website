import json
import os
from urllib.parse import urlsplit
import boto3
from decimal import Decimal

table = boto3.resource("dynamodb").Table(os.environ.get("TABLE_NAME", "AWSSBGOfficers"))

PUBLIC_FIELDS = {
    "officerId",
    "name",
    "positions",
    "program",
    "term",
    "reportsTo",
}


def json_default(value):
    if isinstance(value, Decimal):
        return int(value) if value % 1 == 0 else float(value)
    raise TypeError(f"Cannot serialize {type(value).__name__}")


def response(status_code, body):
    return {
        "statusCode": status_code,
        "headers": {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Headers": "Content-Type,Authorization",
            "Access-Control-Allow-Methods": "GET,OPTIONS",
        },
        "body": json.dumps(body, default=json_default),
    }


def public_officer(item):
    public = {key: item[key] for key in PUBLIC_FIELDS if key in item}
    # Only retain already-public legacy URLs, never managed keys or signed URLs.
    photo = item.get("photo")
    if isinstance(photo, str) and len(photo) <= 2048:
        try:
            url = urlsplit(photo)
            if (url.scheme == "https" and url.hostname and not url.query
                    and not url.username and not url.password):
                public["photo"] = photo
        except ValueError:
            pass
    return public


def handler(event, context):
    method = (
        event.get("httpMethod")
        or event.get("requestContext", {}).get("http", {}).get("method")
        or "GET"
    ).upper()

    if method == "OPTIONS":
        return response(200, {"message": "CORS preflight OK"})

    if method != "GET":
        return response(405, {"message": "Only GET is supported"})

    try:
        items = []
        scan_kwargs = {}

        while True:
            result = table.scan(**scan_kwargs)
            items.extend(result.get("Items", []))

            last_key = result.get("LastEvaluatedKey")
            if not last_key:
                break

            scan_kwargs["ExclusiveStartKey"] = last_key

        published = [
            public_officer(item) for item in items
            if item.get("status") == "published"
        ]

        published.sort(key=lambda item: item.get("name", "").lower())

        return response(200, {
            "items": published,
            "count": len(published),
        })

    except Exception:
        print("Error retrieving public officer records.")
        import traceback
        traceback.print_exc()
        return response(500, {
            "message": "Unable to retrieve officers"
        })

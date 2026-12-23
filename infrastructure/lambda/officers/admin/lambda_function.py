import json
import os
import uuid
from datetime import datetime, timezone
from decimal import Decimal

import boto3

TABLE_NAME = os.environ.get("TABLE_NAME", "AWSSBGOfficers")
table = boto3.resource("dynamodb").Table(TABLE_NAME)

# Must match the options in the "Year level" dropdown of the admin form.
YEAR_LEVELS = ("1st Year", "2nd Year", "3rd Year", "4th Year", "5th Year")

# Old attributes that were replaced by academicYear / yearLevel.
# They are removed from an officer record whenever it is saved.
LEGACY_FIELDS = ("term", "reportsTo")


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
            "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
        },
        "body": json.dumps(body, default=json_default),
    }


def parse_body(event):
    body = event.get("body")
    if isinstance(body, dict):
        return body
    if isinstance(body, str) and body:
        if event.get("isBase64Encoded"):
            import base64
            body = base64.b64decode(body).decode("utf-8")
        return json.loads(body)
    return {}

def is_admin(event):
    authorizer = (
        event.get("requestContext", {})
        .get("authorizer", {})
    )

    claims = authorizer.get("claims") or authorizer.get("jwt", {}).get("claims", {})

    # Some authorizer configurations expose claims differently.
    if not isinstance(claims, dict):
        return False

    if not claims.get("sub"):
        return False

    groups = claims.get("cognito:groups", [])

    if isinstance(groups, str):
        groups = groups.strip()

        # Handle a single group or JSON-style group lists.
        if groups.startswith("["):
            try:
                groups = json.loads(groups)
            except json.JSONDecodeError:
                groups = groups.replace("[", "").replace("]", "")
                groups = groups.replace('"', "").replace("'", "")
                groups = groups.split(",")

        else:
            groups = [groups]

    if not isinstance(groups, list):
        return False

    return "Admins" in [
        group.strip()
        for group in groups
        if isinstance(group, str)
    ]


def handler(event, context):
    try:
        # Support API Gateway REST API and HTTP API event formats.
        http = event.get("requestContext", {}).get("http", {})
        method = (
            event.get("httpMethod")
            or http.get("method")
            or event.get("method")
            or "GET"
        ).upper()

        if method == "OPTIONS":
            return response(200, {"message": "CORS preflight OK"})
        if not is_admin(event):
            return response(
                403,
                {"message": "Administrator access required"}
            )
        path = (
            event.get("path")
            or http.get("path")
            or event.get("rawPath")
            or ""
        ).rstrip("/")

        path_parameters = event.get("pathParameters") or {}
        officer_id = (
            path_parameters.get("officerId")
            or path_parameters.get("id")
        )

        # Also support direct Lambda tests and paths ending in an officer ID.
        if not officer_id:
            parts = [part for part in path.split("/") if part]
            if parts and parts[-1] not in ("officers", "admin"):
                officer_id = parts[-1]

        if method == "GET":
            if officer_id:
                result = table.get_item(
                    Key={"officerId": officer_id}, ConsistentRead=True
                )
                item = result.get("Item")
                if not item:
                    return response(404, {"message": "Officer not found"})
                return response(200, item)

            items = []
            scan_kwargs = {"ConsistentRead": True}
            while True:
                result = table.scan(**scan_kwargs)
                items.extend(result.get("Items", []))
                last_key = result.get("LastEvaluatedKey")
                if not last_key:
                    break
                scan_kwargs["ExclusiveStartKey"] = last_key

            items.sort(key=lambda item: item.get("name", "").lower())
            return response(200, {"items": items, "count": len(items)})

        if method == "POST":
            data = parse_body(event)

            name = str(data.get("name", "")).strip()
            if not name:
                return response(400, {"message": "Name is required"})

            positions = data.get("positions", [])
            if not isinstance(positions, list):
                return response(400, {"message": "Positions must be a list"})

            status = data.get("status", "draft")
            if status not in ("draft", "published"):
                return response(400, {"message": "Invalid status"})

            year_level = str(data.get("yearLevel", "")).strip()
            if year_level and year_level not in YEAR_LEVELS:
                return response(400, {"message": "Invalid year level"})

            now = datetime.now(timezone.utc).isoformat()
            item = {
                "officerId": str(data.get("officerId") or uuid.uuid4()),
                "name": name,
                "photo": data.get("photo", ""),
                "positions": positions,
                "birthdate": data.get("birthdate", ""),
                "contactNumber": data.get("contactNumber", ""),
                "program": data.get("program", ""),
                "studentNumber": data.get("studentNumber", ""),
                "yearLevel": year_level,
                "academicYear": str(data.get("academicYear", "")).strip(),
                "cdmEmail": data.get("cdmEmail", ""),
                "personalEmail": data.get("personalEmail", ""),
                "email": data.get("email", ""),
                "status": status,
                "createdAt": now,
                "updatedAt": now,
            }

            # Avoid accidentally overwriting an existing record.
            table.put_item(
                Item=item,
                ConditionExpression="attribute_not_exists(officerId)",
            )
            return response(201, item)

        if method in ("PUT", "PATCH"):
            if not officer_id:
                return response(400, {"message": "Officer ID is required"})

            data = parse_body(event)
            allowed_fields = {
                "name", "photo", "positions", "birthdate",
                "contactNumber", "program", "studentNumber",
                "yearLevel", "academicYear",
                "cdmEmail", "personalEmail", "email",
                "status",
            }
            updates = {
                key: value for key, value in data.items()
                if key in allowed_fields
            }

            if not updates:
                return response(400, {"message": "No editable fields supplied"})

            if "name" in updates and not str(updates["name"]).strip():
                return response(400, {"message": "Name cannot be empty"})

            if "positions" in updates and not isinstance(updates["positions"], list):
                return response(400, {"message": "Positions must be a list"})

            if "status" in updates and updates["status"] not in ("draft", "published"):
                return response(400, {"message": "Invalid status"})

            if "yearLevel" in updates:
                updates["yearLevel"] = str(updates["yearLevel"]).strip()
                if updates["yearLevel"] and updates["yearLevel"] not in YEAR_LEVELS:
                    return response(400, {"message": "Invalid year level"})

            if "academicYear" in updates:
                updates["academicYear"] = str(updates["academicYear"]).strip()

            updates["updatedAt"] = datetime.now(timezone.utc).isoformat()

            expression_names = {}
            expression_values = {}
            set_parts = []

            for index, (key, value) in enumerate(updates.items()):
                name_token = f"#f{index}"
                value_token = f":v{index}"
                expression_names[name_token] = key
                expression_values[value_token] = value
                set_parts.append(f"{name_token} = {value_token}")

            # Drop the retired attributes (term, reportsTo) from this record.
            remove_parts = []
            for index, key in enumerate(LEGACY_FIELDS):
                name_token = f"#r{index}"
                expression_names[name_token] = key
                remove_parts.append(name_token)

            update_expression = "SET " + ", ".join(set_parts)
            if remove_parts:
                update_expression += " REMOVE " + ", ".join(remove_parts)

            result = table.update_item(
                Key={"officerId": officer_id},
                UpdateExpression=update_expression,
                ExpressionAttributeNames=expression_names,
                ExpressionAttributeValues=expression_values,
                ConditionExpression="attribute_exists(officerId)",
                ReturnValues="ALL_NEW",
            )
            return response(200, result["Attributes"])

        if method == "DELETE":
            if not officer_id:
                return response(400, {"message": "Officer ID is required"})

            table.delete_item(
                Key={"officerId": officer_id},
                ConditionExpression="attribute_exists(officerId)",
            )
            return response(200, {
                "message": "Officer deleted successfully",
                "officerId": officer_id,
            })

        return response(405, {"message": f"Method {method} not supported"})

    except json.JSONDecodeError:
        return response(400, {"message": "Request body contains invalid JSON"})
    except table.meta.client.exceptions.ConditionalCheckFailedException:
        return response(404, {
            "message": "Officer not found, or that officer ID already exists"
        })
    except Exception:
        print("Unexpected error while processing officer request.")
        import traceback
        traceback.print_exc()
        return response(500, {"message": "Internal server error"})
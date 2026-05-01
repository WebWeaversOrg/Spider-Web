"""
SES-triggered Lambda that processes UWM credit score update emails
and updates the matching Opportunity in Salesforce (FICO + stage → Credit Pulled).

Trigger: SES receipt rule (direct Lambda invocation).
Credentials: AWS Secrets Manager secret `sf/uwm_loan_import_webhook` with keys:
  - client_id, client_secret, login_url, username
"""
import json
import logging
import os
import re
from email import policy
from email.parser import BytesParser
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from urllib.error import HTTPError

import boto3

logger = logging.getLogger()
logger.setLevel(logging.INFO)

SECRET_NAME = os.environ.get("SF_SECRET_NAME", "sf/uwm_loan_import_webhook")
SECRET_REGION = os.environ.get("SF_SECRET_REGION", "us-east-1")
SF_API_VERSION = os.environ.get("SF_API_VERSION", "v65.0")

_sf_token_cache = {"access_token": None, "instance_url": None}


def handler(event, context):
    logger.info("Received SES event")

    try:
        ses_record = event["Records"][0]["ses"]
        mail = ses_record["mail"]
        receipt = ses_record["receipt"]

        subject = next(
            (h["value"] for h in mail["headers"] if h["name"].lower() == "subject"),
            ""
        )

        # Pull the raw email content — SES provides it via `content` for sync invocations
        raw_content = ses_record.get("content", "")
        body_text = _extract_body(raw_content) if raw_content else ""

        loan_number = _parse_loan_number(body_text, subject)
        new_score = _parse_new_score(body_text)

        logger.info(
            "Parsed loan=%s score=%s subject=%r",
            loan_number, new_score, subject
        )

        if not loan_number or not new_score:
            logger.warning(
                "Missing required fields — loan=%s score=%s — skipping",
                loan_number, new_score
            )
            return {"statusCode": 200, "body": "parsed but insufficient"}

        result = _update_opportunity(loan_number, new_score)
        logger.info("Update result: %s", result)
        return {"statusCode": 200, "body": json.dumps(result)}

    except Exception as e:
        logger.error("Handler error: %s", e, exc_info=True)
        # Return 200 so SES doesn't retry — we've logged the issue
        return {"statusCode": 200, "body": f"error: {e}"}


def _extract_body(raw_content: str) -> str:
    """Parse MIME content; return plain-text body."""
    try:
        msg = BytesParser(policy=policy.default).parsebytes(raw_content.encode("utf-8"))
        if msg.is_multipart():
            for part in msg.walk():
                if part.get_content_type() == "text/plain":
                    return part.get_content()
            # Fall back to HTML stripped
            for part in msg.walk():
                if part.get_content_type() == "text/html":
                    html = part.get_content()
                    return re.sub(r"<[^>]+>", " ", html)
        return msg.get_content() if msg.get_content_type() == "text/plain" else ""
    except Exception as e:
        logger.warning("MIME parse failed: %s — using raw content", e)
        return raw_content


def _parse_loan_number(body: str, subject: str) -> str | None:
    """Extract UWM loan number. Format: 'FICO Score on 1526183296-Lastname'
    or in subject 'Credit Score Update - Lastname - 1526183296'."""
    m = re.search(r"(?i)on\s+(\d{7,12})[-\s]", body)
    if m:
        return m.group(1)
    m = re.search(r"(\d{7,12})", subject or "")
    if m:
        return m.group(1)
    return None


def _parse_new_score(body: str) -> int | None:
    """Extract new FICO from 'changed from 700 to 806'."""
    m = re.search(r"(?i)changed\s+from\s+\d+\s+to\s+(\d{3})", body)
    return int(m.group(1)) if m else None


def _get_sf_token() -> dict:
    """OAuth 2.0 client credentials flow against Salesforce Connected App."""
    if _sf_token_cache["access_token"]:
        return _sf_token_cache

    secret = _get_secret()
    token_url = f"{secret['login_url']}/services/oauth2/token"
    data = urlencode({
        "grant_type": "client_credentials",
        "client_id": secret["client_id"],
        "client_secret": secret["client_secret"],
    }).encode()
    req = Request(token_url, data=data, method="POST")
    req.add_header("Content-Type", "application/x-www-form-urlencoded")
    with urlopen(req, timeout=10) as resp:
        body = json.loads(resp.read())
    _sf_token_cache["access_token"] = body["access_token"]
    _sf_token_cache["instance_url"] = body["instance_url"]
    return _sf_token_cache


def _get_secret() -> dict:
    client = boto3.client("secretsmanager", region_name=SECRET_REGION)
    resp = client.get_secret_value(SecretId=SECRET_NAME)
    return json.loads(resp["SecretString"])


def _update_opportunity(loan_number: str, new_score: int) -> dict:
    """Find Opp by UWM_Loan_Number__c, update FICO + Stage."""
    tok = _get_sf_token()
    base = f"{tok['instance_url']}/services/data/{SF_API_VERSION}"

    # Query
    soql = (
        f"SELECT Id, FICO_Score__c, StageName FROM Opportunity "
        f"WHERE UWM_Loan_Number__c = '{loan_number}' LIMIT 1"
    )
    query_url = f"{base}/query?{urlencode({'q': soql})}"
    req = Request(query_url)
    req.add_header("Authorization", f"Bearer {tok['access_token']}")
    with urlopen(req, timeout=10) as resp:
        records = json.loads(resp.read()).get("records", [])

    if not records:
        return {"matched": False, "loan_number": loan_number}

    opp_id = records[0]["Id"]
    old_score = records[0].get("FICO_Score__c")
    old_stage = records[0].get("StageName")

    # Update
    patch_url = f"{base}/sobjects/Opportunity/{opp_id}"
    payload = json.dumps({"FICO_Score__c": new_score, "StageName": "Credit Pulled"}).encode()
    req = Request(patch_url, data=payload, method="PATCH")
    req.add_header("Authorization", f"Bearer {tok['access_token']}")
    req.add_header("Content-Type", "application/json")
    try:
        urlopen(req, timeout=10)
    except HTTPError as e:
        err_body = e.read().decode()
        logger.error("PATCH failed %s: %s", e.code, err_body)
        return {"matched": True, "updated": False, "error": err_body}

    return {
        "matched": True,
        "updated": True,
        "opp_id": opp_id,
        "fico": {"old": old_score, "new": new_score},
        "stage": {"old": old_stage, "new": "Credit Pulled"},
    }

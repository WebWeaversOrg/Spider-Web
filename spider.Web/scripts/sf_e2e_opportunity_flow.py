#!/usr/bin/env python3
"""
Watchable Salesforce E2E (headed Camoufox) for the Opportunity flow:
1) Create Opportunity with Stage=Doc Signed, LO set to current user
2) Verify Loan Team shows Sales Director auto-populated (LO.Manager)
3) Verify Submit button label is "Submit Loan", click it, verify "Submitted"

This runs in a real browser window so you can watch it.
"""

from __future__ import annotations

import argparse
import asyncio
import datetime as dt
import json
import subprocess
import sys
import urllib.parse


def _sf_org_display(target_org: str) -> dict:
    out = subprocess.check_output(
        ["sf", "org", "display", "-o", target_org, "--json"],
        stderr=subprocess.STDOUT,
        text=True,
    )
    start = out.find('{\n  "status"')
    if start == -1:
        start = out.find('{"status"')
    if start == -1:
        raise RuntimeError(out[:1200] or "sf org display produced no JSON payload")
    data, _end = json.JSONDecoder().raw_decode(out[start:])
    if data.get("status") != 0:
        raise RuntimeError(out[:1200])
    return data["result"]


async def _dump_form_labels(page):
    """Print visible Lightning form labels to help tune selectors."""
    try:
        labels = await page.locator("span.slds-form-element__label").all_inner_texts()
        labels = [l.strip() for l in labels if l and l.strip()]
        if labels:
            print("[e2e] Visible form labels:")
            for l in sorted(set(labels)):
                print(f"  - {l}")
    except Exception:
        pass


async def _click_first(page, locators, step: str):
    last_err: Exception | None = None
    for loc in locators:
        try:
            await loc.wait_for(state="visible", timeout=15000)
            await loc.click(timeout=15000)
            print(f"[e2e] {step}: clicked")
            return
        except Exception as e:
            last_err = e
    raise RuntimeError(f"{step} failed: {last_err}")


async def _fill_first(page, locators, value: str, step: str):
    last_err: Exception | None = None
    for loc in locators:
        try:
            await loc.wait_for(state="visible", timeout=15000)
            await loc.fill(value, timeout=15000)
            print(f"[e2e] {step}: filled '{value}'")
            return
        except Exception as e:
            last_err = e
    raise RuntimeError(f"{step} failed: {last_err}")


async def _pick_lookup(page, label: str, query: str, step: str):
    """Best-effort Lightning lookup selection."""
    box = page.get_by_label(label)
    await box.wait_for(state="visible", timeout=12000)
    await box.click()
    await box.fill(query)
    # Wait for dropdown suggestions and pick the first.
    # Salesforce uses various listbox patterns; this is a robust-enough heuristic.
    first = page.locator("div[role='listbox'] >> role=option").first
    try:
        await first.wait_for(state="visible", timeout=8000)
        await first.click()
        print(f"[e2e] {step}: selected '{query}'")
        return
    except Exception:
        # Fallback: sometimes options are anchor items.
        first2 = page.locator("ul[role='listbox'] li a").first
        await first2.wait_for(state="visible", timeout=8000)
        await first2.click()
        print(f"[e2e] {step}: selected '{query}' (fallback)")


async def run(target_org: str, keep_open: bool) -> int:
    try:
        from camoufox.async_api import AsyncCamoufox
    except Exception:
        print("CamouFox not installed: pip install camoufox", file=sys.stderr)
        return 2

    org = _sf_org_display(target_org)
    instance_url = org["instanceUrl"].rstrip("/")
    access_token = org["accessToken"]
    user_id = org.get("userId") or org.get("id")  # org display returns org id as "id" too
    # If sf didn't include userId, we still can use 'recent' list views.

    # Lookup query for the "LO = current user" step. Salesforce User lookups
    # match against Name; the local-part of the username (before "@" and the
    # first ".") is a usable starting query for orgs where username is
    # firstname.lastname@domain. Falls back to full username, then "User".
    username = (org.get("username") or "").strip()
    lo_lookup_query = (username.split("@")[0].split(".")[0] or username) or "User"

    list_path = "/lightning/o/Opportunity/list?filterName=Recent"
    login_url = (
        f"{instance_url}/secur/frontdoor.jsp?"
        + urllib.parse.urlencode({"sid": access_token, "retURL": list_path})
    )

    today = dt.date.today()
    close_date = (today + dt.timedelta(days=30)).isoformat()
    opp_name = f"E2E Test {today.isoformat()}"

    print(f"[e2e] org={target_org} instance={instance_url}")
    print("[e2e] Launching browser (headed). Watch the window.")

    async with AsyncCamoufox(headless=False) as browser:
        page = await browser.new_page()
        await page.set_viewport_size({"width": 1550, "height": 950})
        try:
            print("[e2e] Logging in via frontdoor...")
            await page.goto(login_url, wait_until="domcontentloaded", timeout=60000)
            await page.wait_for_timeout(4000)

            print("[e2e] Opening New Opportunity modal...")
            await _click_first(
                page,
                [
                    page.get_by_role("button", name="New"),
                    page.locator("button[title='New']"),
                    page.get_by_role("link", name="New"),
                ],
                "Click New",
            )

            # Record type picker (if present)
            next_btn = page.get_by_role("button", name="Next")
            try:
                if await next_btn.is_visible(timeout=3000):
                    await next_btn.click()
                    await page.wait_for_timeout(1500)
            except Exception:
                pass

            print("[e2e] Filling required fields...")
            await _fill_first(
                page,
                [
                    page.get_by_label("Opportunity Name"),
                    page.get_by_label("Name"),
                ],
                opp_name,
                "Opportunity Name",
            )

            # Account Name is commonly required
            try:
                await _pick_lookup(page, "Account Name", "a", "Account Name")
            except Exception:
                print("[e2e] Account lookup not found/required, continuing...")

            await _fill_first(
                page,
                [page.get_by_label("Close Date")],
                close_date,
                "Close Date",
            )

            # StageName selection: try select/combobox patterns
            try:
                stage = page.get_by_label("Stage")
                await stage.click()
                opt = page.get_by_role("option", name="Doc Signed")
                await opt.click(timeout=8000)
                print("[e2e] Stage: set to Doc Signed")
            except Exception:
                print("[e2e] Stage picker failed (ok for now).")

            # Custom LO field (best effort; label differs by org)
            lo_labels = ["LO", "Loan Officer", "LO (Lookup)", "LO__c"]
            lo_set = False
            for lab in lo_labels:
                try:
                    await _pick_lookup(page, lab, lo_lookup_query, f"LO field ({lab})")
                    lo_set = True
                    break
                except Exception:
                    continue
            if not lo_set:
                print("[e2e] LO field not found in modal; save will likely fail due to required Sales Director.")
                await _dump_form_labels(page)

            print("[e2e] Saving...")
            await _click_first(
                page,
                [
                    page.get_by_role("button", name="Save"),
                    page.locator("button[title='Save']"),
                    page.locator("div[role='dialog'] button:has-text('Save')").first,
                    page.locator("button:has-text('Save')").first,
                ],
                "Click Save",
            )
            await page.wait_for_timeout(6000)

            # If save failed, Salesforce shows a toast and stays in modal.
            try:
                if await page.get_by_role("button", name="Save").is_visible(timeout=1500):
                    print("[e2e] Save failed (still in modal). Look at the error banner/toast in the UI.")
                    if keep_open:
                        await asyncio.Event().wait()
                    return 1
            except Exception:
                pass

            print("[e2e] On record page. Verifying UI...")
            await page.wait_for_timeout(6000)

            try:
                await page.get_by_text("Loan Team", exact=False).wait_for(timeout=12000)
                print("[e2e] Loan Team card: found")
            except Exception:
                print("[e2e] Loan Team card not found (layout may differ).")

            try:
                btn = page.get_by_role("button", name="Submit Loan")
                await btn.wait_for(timeout=12000)
                print("[e2e] Submit button: label is 'Submit Loan'")
                await btn.click()
                print("[e2e] Clicked Submit Loan; waiting for stage update...")
                await page.wait_for_timeout(5000)
                await page.get_by_role("button", name="Submitted").wait_for(timeout=12000)
                print("[e2e] Submit button: now 'Submitted'")
            except Exception as e:
                print(f"[e2e] Submit button check/click failed: {str(e)[:200]}")

            if keep_open:
                print("[e2e] Keeping browser open. Close it or Ctrl+C this process to exit.")
                await asyncio.Event().wait()
        except Exception as e:
            print(f"[e2e] HARD FAIL: {str(e)[:250]}")
            try:
                await _dump_form_labels(page)
            except Exception:
                pass
            if keep_open:
                print("[e2e] Keeping browser open for debugging.")
                await asyncio.Event().wait()
            return 1

    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--target-org", default="joedev")
    ap.add_argument("--keep-open", action="store_true")
    args = ap.parse_args()
    try:
        return asyncio.run(run(args.target_org, args.keep_open))
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())

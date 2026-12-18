"""Print the fatal and error issues of the Gradle lint reports, if there are any.

Usage: python3 scripts/ci-lint-errors.py android/app/build/reports
"""
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

reports = Path(sys.argv[1] if len(sys.argv) > 1 else "app/build/reports")
for path in sorted(reports.glob("lint-results*.xml")):
    for issue in ET.parse(path).getroot().iter("issue"):
        if issue.get("severity") in ("Fatal", "Error"):
            location = issue.find("location")
            where = location.get("file") if location is not None else ""
            print("LINT", issue.get("id"), issue.get("message"), where)

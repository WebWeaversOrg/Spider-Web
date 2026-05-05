Deploy instructions
===================

Option A (recommended)
- Upload this zip as Lambda code.
- Runtime: Node.js
- Handler: index.handler

Option B
- If you upload the original file name instead of index.js, set Handler to:
  uwmMismoXmlGeneratorLambda-stage.handler

Why the earlier error happened
- AWS was configured for handler index.handler.
- The zip did not contain index.js at the root.
- Lambda failed before your code executed.

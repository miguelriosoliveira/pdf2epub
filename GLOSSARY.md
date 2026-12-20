# pdf2epub

pdf2epub converts scanned PDF books into EPUB files while preserving traceable evidence of what source material was represented in the output.

## Language

**Publication decision**:
The final verdict for an EPUB: publishable, draft-only, or blocked. A decision is derived from **Publication evidence** and applies to the complete artifact.

**Publication evidence**:
The combined source, transformation, archive, and packaged-content findings used to derive a **Publication decision**.
_Avoid_: verification result, build result

**Source inventory**:
The independent record of meaningful and excluded source regions from the original PDF, including page failures and their relationships.
_Avoid_: OCR output, coverage projection

**Current evidence**:
**Publication evidence** whose source, OCR, workspace edits, and expected output still correspond to the same inputs. Stale or incomplete evidence is not current.
_Avoid_: latest report, successful report

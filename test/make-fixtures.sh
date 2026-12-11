#!/usr/bin/env bash
# Builds the test PDFs with pdflatex.
#   doc-a.pdf  base document: 6 chapters, sections, subsections
#   doc-b.pdf  same document with a longer chapter 1 and one more section in chapter 4
#   form.pdf   print test: a text field on a portrait page, then a landscape page
#   encrypted.pdf  doc-a.pdf with the user password "secret" (needs qpdf)
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p fixtures build

write_tex() {
  local variant=$1 out=$2
  {
    cat <<'EOF'
\documentclass[11pt]{report}
\usepackage[a4paper,margin=2.5cm]{geometry}
\usepackage{lipsum}
\usepackage[bookmarksopen=false]{hyperref}
\begin{document}
\tableofcontents
EOF
    for c in 1 2 3 4 5 6; do
      echo "\\chapter{Chapter $c}"
      echo "\\lipsum[1-2]"
      if [[ $variant == b && $c == 1 ]]; then
        echo "\\lipsum[3-6]"
      fi
      for s in 1 2 3; do
        echo "\\section{Section $c.$s}"
        echo "\\lipsum[$((s + 1))]"
        for u in 1 2; do
          echo "\\subsection{Subsection $c.$s.$u}"
          echo "\\lipsum[$((u + 2))]"
        done
      done
      if [[ $variant == b && $c == 4 ]]; then
        echo "\\section{Added Section 4.4}"
        echo "\\lipsum[7]"
      fi
    done
    echo "\\end{document}"
  } >"build/$out.tex"
  (cd build && pdflatex -interaction=batchmode "$out.tex" >/dev/null && pdflatex -interaction=batchmode "$out.tex" >/dev/null)
  cp "build/$out.pdf" "fixtures/$out.pdf"
}

write_form() {
  cat >build/form.tex <<'EOF'
\documentclass{article}
\usepackage[a4paper]{geometry}
\usepackage{hyperref}
\pagestyle{empty}
\begin{document}
\begin{Form}
\TextField[name=name,width=8cm,height=1cm]{Name:}
\end{Form}
\newpage
\pdfpagewidth=297mm
\pdfpageheight=210mm
Landscape page.
\end{document}
EOF
  (cd build && pdflatex -interaction=batchmode form.tex >/dev/null)
  cp build/form.pdf fixtures/form.pdf
}

write_encrypted() {
  qpdf --encrypt --user-password=secret --owner-password=owner --bits=256 -- fixtures/doc-a.pdf fixtures/encrypted.pdf
}

write_tex a doc-a
write_tex b doc-b
write_form
write_encrypted
rm -rf build
ls -l fixtures

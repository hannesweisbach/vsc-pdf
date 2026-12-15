#!/usr/bin/env bash
# Builds the test PDFs with pdflatex.
#   doc-a.pdf  base document: 6 chapters, sections, subsections
#   doc-b.pdf  same document with a longer chapter 1 and one more section in chapter 4
#   form.pdf   print test: a text field on a portrait page, then a landscape page
#   encrypted.pdf  doc-a.pdf with the user password "secret" (needs qpdf)
#   comments.pdf  2 pages with comments: a note with two replies, a highlight,
#                 a hidden note, a strikeout without text, a note without a date;
#                 then a landscape page without comments, wider than the others
#   comments-classic.pdf  comments.pdf with a cross-reference table in place of
#                 streams, and without object streams (needs qpdf)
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

write_comments() {
  cat >build/comments.tex <<'EOF'
\documentclass{article}
\usepackage[a4paper,margin=2.5cm]{geometry}
\usepackage{lipsum}
\usepackage{zref-savepos}
\pagestyle{empty}
% \note{author}{date}{contents}: a note at the current position.
% \reply{author}{date}{contents}: a reply to the last \note or \reply.
\newcommand\note[3]{%
  \pdfannot width 20bp height 20bp depth 0pt
    {/Subtype /Text /Name /Comment /T (#1) /M (#2) /Contents (#3) /C [1 0.8 0]}%
  \xdef\lastnote{\the\pdflastannot}}
\newcommand\reply[3]{%
  \pdfannot width 20bp height 20bp depth 0pt
    {/Subtype /Text /Name /Comment /IRT \lastnote\space 0 R /T (#1) /M (#2) /Contents (#3)}%
  \xdef\lastnote{\the\pdflastannot}}
% \markup{subtype}{author}{date}{contents}{text}: a Highlight, Underline or
% StrikeOut over text on one line, with QuadPoints in bp from the position
% of the text (two runs). The quadrilateral has the height of the line:
% pdf.js finds the text under it by the middle of the baseline of each glyph.
\newcounter{markup}
\newsavebox\markupbox
\newcommand\markup[5]{%
  \leavevmode
  \stepcounter{markup}%
  \sbox\markupbox{\strut #5}%
  \zsavepos{markup\themarkup}%
  \edef\mx{\fpeval{\zposx{markup\themarkup}/65781.76}}%
  \edef\my{\fpeval{\zposy{markup\themarkup}/65781.76}}%
  \edef\mr{\fpeval{\mx + \wd\markupbox*72/72.27}}%
  \edef\mt{\fpeval{\my + \ht\markupbox*72/72.27}}%
  \edef\mb{\fpeval{\my - \dp\markupbox*72/72.27}}%
  \pdfannot width \wd\markupbox height \ht\markupbox depth \dp\markupbox
    {/Subtype /#1 /T (#2) /M (#3) /Contents (#4) /C [1 0.9 0]
     /QuadPoints [\mx\space\mt\space\mr\space\mt\space\mx\space\mb\space\mr\space\mb]}%
  \usebox\markupbox}
\begin{document}
\section{First Page}
\note{Anna}{D:20261205103000+01'00'}{Cite the 2019 paper here.}
\reply{Bob}{D:20261206090000+01'00'}{Done.}
\reply{Anna}{D:20261206100000+01'00'}{Thanks.}
\lipsum[1]
\markup{Highlight}{Bob}{D:20261205110000+01'00'}{Rephrase this sentence.}{This sentence is marked.}
\lipsum[2]
\pdfannot width 1cm height 1cm depth 0pt {/Subtype /Text /F 2 /T (Eve) /Contents (Hidden note)}
\newpage
\section{Second Page}
\markup{StrikeOut}{Anna}{D:20261207080000+01'00'}{}{Remove these words.}
\lipsum[3]
\note{Carl}{}{A note without a date.}
\newpage
\pdfpagewidth=297mm
\pdfpageheight=210mm
\section{Wide Page}
The view can scroll sideways, also when the other pages fit in its width.
\end{document}
EOF
  (cd build && pdflatex -interaction=batchmode comments.tex >/dev/null && pdflatex -interaction=batchmode comments.tex >/dev/null)
  cp build/comments.pdf fixtures/comments.pdf
}

write_encrypted() {
  qpdf --encrypt --user-password=secret --owner-password=owner --bits=256 -- fixtures/doc-a.pdf fixtures/encrypted.pdf
}

write_tex a doc-a
write_tex b doc-b
write_form
write_encrypted
write_comments
qpdf --object-streams=disable --compress-streams=y fixtures/comments.pdf fixtures/comments-classic.pdf
rm -rf build
ls -l fixtures

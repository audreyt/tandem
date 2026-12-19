import QtQuick
import qs.Commons
import qs.Ui

// The approval payload, always in full: it wraps and is never elided.
BorderSurface {
  id: root

  property string text: ""

  color: Style.normalFill
  borderSpec: Border.flat(Style.normalBorderColor, Style.spacing.hairline)
  padding: Style.spacing.lg
  radius: Style.spacing.labelGap
  implicitHeight: label.implicitHeight + contentTopInset + contentBottomInset

  PlainText {
    id: label
    x: root.contentLeftInset
    y: root.contentTopInset
    width: root.width - root.contentLeftInset - root.contentRightInset
    text: root.text
    wrapMode: Text.Wrap
    lineHeight: 1.25
  }
}

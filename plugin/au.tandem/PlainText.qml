import QtQuick
import qs.Commons
import qs.Commons as Commons

// The only Text in this plugin. Text from the state file, the latch and the
// chord table is untrusted, so nothing here is ever read as markup.
Text {
  // Labels and detail that sit behind the main text.
  property bool secondary: false

  textFormat: Text.PlainText
  color: secondary ? Util.alpha(Commons.Color.popups.text, 0.66) : Commons.Color.popups.text
  font.family: Style.font.family
  font.pixelSize: Style.font.body
}

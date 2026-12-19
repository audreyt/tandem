import QtQuick
import qs.Commons as Commons
import "Model.js" as Model

// The plugin's catalogs, following the language picked in Omarchy the way
// Commons.Translations does. It exists because `locale` can also name the
// language outright, which is how a render in a given language is asked for.
QtObject {
  id: root

  property string locale: ""

  readonly property string language: locale !== "" ? locale : Commons.I18n.language
  readonly property string baseLanguage: language.split("-")[0]
  readonly property string directory: decodeURIComponent(String(Qt.resolvedUrl("i18n")).replace(/^file:\/\//, ""))
  readonly property var catalog: Model.mergeCatalogs([english.text, base.text, regional.text])

  function t(key) {
    var value = root.catalog[key]
    return typeof value === "string" ? value : key
  }

  function path(code) {
    return /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(code) ? root.directory + "/" + code + ".json" : ""
  }

  property Commons.WatchedFile english: Commons.WatchedFile {
    path: root.path("en")
  }
  property Commons.WatchedFile base: Commons.WatchedFile {
    path: root.baseLanguage !== root.language && root.baseLanguage !== "en" ? root.path(root.baseLanguage) : ""
  }
  property Commons.WatchedFile regional: Commons.WatchedFile {
    path: root.language !== "en" ? root.path(root.language) : ""
  }
}

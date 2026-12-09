import { act } from './act'
import { audio } from './audio'
import { clipboard } from './clipboard'
import { computer } from './computer'
import { consent_dismiss } from './consent-dismiss'
import { consoleTool } from './console'
import { cookies } from './cookies'
import { crawl } from './crawl'
import { dialog } from './dialog'
import { diff } from './diff'
import { document_docx } from './document-docx'
import { document_parse_invoice } from './document-parse-invoice'
import { document_pdf } from './document-pdf'
import { document_pptx } from './document-pptx'
import { document_read } from './document-read'
import { document_csv, document_xlsx } from './document-xlsx'
import { download } from './download'
import { downloads } from './downloads'
import { drop } from './drop'
import { emulate } from './emulate'
import { evaluate } from './evaluate'
import { extract } from './extract'
import { file_chooser } from './file-chooser'
import { fill_from_document } from './fill-from-document'
import { find } from './find'
import type { ToolDefinition } from './framework'
import { grep } from './grep'
import { highlight } from './highlight'
import { history } from './history'
import { http_auth } from './http-auth'
import { image_annotate } from './image-annotate'
import { native_prompt } from './native-prompt'
import { navigate } from './navigate'
import { network } from './network'
import { network_route } from './network-route'
import { pdf } from './pdf'
import { pdf_form } from './pdf-form'
import { pdf_read } from './pdf-read'
import { performance } from './performance'
import { point } from './point'
import { popups } from './popups'
import { read } from './read'
import { run } from './run'
import { screenshot } from './screenshot'
import { screenshot_marks } from './screenshot-marks'
import { site_permissions } from './site-permissions'
import { snapshot } from './snapshot'
import { tab_groups } from './tab-groups'
import { tabs } from './tabs'
import { tabs_read } from './tabs-read'
import { upload } from './upload'
import { verify } from './verify'
import { video } from './video'
import { wait } from './wait'
import { web_read } from './web-read'
import { webmcp } from './webmcp'
import { windows } from './windows'

export const BROWSER_TOOLS: readonly ToolDefinition[] = [
  tabs,
  tab_groups,
  history,
  navigate,
  snapshot,
  find,
  diff,
  act,
  verify,
  dialog,
  file_chooser,
  popups,
  download,
  downloads,
  upload,
  drop,
  clipboard,
  read,
  web_read,
  tabs_read,
  consent_dismiss,
  grep,
  extract,
  crawl,
  fill_from_document,
  screenshot,
  screenshot_marks,
  computer,
  highlight,
  point,
  image_annotate,
  pdf,
  pdf_read,
  video,
  audio,
  pdf_form,
  document_pdf,
  document_pptx,
  document_read,
  document_parse_invoice,
  document_docx,
  document_xlsx,
  document_csv,
  wait,
  windows,
  emulate,
  evaluate,
  consoleTool,
  network,
  network_route,
  performance,
  cookies,
  webmcp,
  run,
  site_permissions,
  http_auth,
  native_prompt,
]

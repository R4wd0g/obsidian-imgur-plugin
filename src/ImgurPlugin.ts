import {
  CanvasView,
  Editor,
  EditorPosition,
  MarkdownFileInfo,
  MarkdownView,
  Menu,
  Notice,
  Plugin,
  ReferenceCache,
  TFile,
} from 'obsidian'

import DragEventCopy from './aux-event-classes/DragEventCopy'
import { createImgurCanvasPasteHandler } from './Canvas'
import AuthenticatedImgurClient from './imgur/AuthenticatedImgurClient'
import ImgurSize from './imgur/resizing/ImgurSize'
import editorCheckCallbackFor from './imgur/resizing/plugin-callback'
import { DEFAULT_SETTINGS, ImgurPluginSettings } from './plugin-settings'
import ImgurPluginSettingsTab from './ui/ImgurPluginSettingsTab'
import InfoModal from './ui/InfoModal'
import RemoteUploadConfirmationDialog from './ui/RemoteUploadConfirmationDialog'
import UpdateLinksConfirmationModal from './ui/UpdateLinksConfirmationModal'
import ApiError from './uploader/ApiError'
import ImageUploader from './uploader/ImageUploader'
import buildUploaderFrom from './uploader/imgUploaderFactory'
import ImgurAuthenticatedUploader from './uploader/imgur/ImgurAuthenticatedUploader'
import { findLocalFileUnderCursor, replaceFirstOccurrence } from './utils/editor'
import { allFilesAreImages } from './utils/FileList'
import { fixImageTypeIfNeeded, removeReferenceIfPresent } from './utils/misc'
import {
  filesAndLinksStatsFrom,
  getAllCachedReferencesForFile,
  replaceAllLocalReferencesWithRemoteOne,
} from './utils/obsidian-vault'
import { generatePseudoRandomId } from './utils/pseudo-random'

interface LocalImageInEditor {
  image: {
    file: TFile
    start: EditorPosition
    end: EditorPosition
  }
  editor: Editor
  noteFile: TFile
}

export default class ImgurPlugin extends Plugin {
  _settings: ImgurPluginSettings

  get settings() {
    return this._settings
  }

  private _imgUploader: ImageUploader

  get imgUploader(): ImageUploader {
    return this._imgUploader
  }

  private customPasteEventCallback = async (
    e: ClipboardEvent,
    editor: Editor,
    markdownView: MarkdownView,
  ) => {
    if (!this.imgUploader) {
      ImgurPlugin.showUnconfiguredPluginNotice()
      return
    }

    const clipboardFiles = e.clipboardData?.files
    if (!clipboardFiles || !allFilesAreImages(clipboardFiles)) return

    // Keep the File objects, not the event's FileList, before waiting for the dialog.
    const files = Array.from(clipboardFiles)
    const note = markdownView.file
    const selection = { from: editor.getCursor('from'), to: editor.getCursor('to'), document: editor.getValue() }
    e.preventDefault()

    if (this._settings.showRemoteUploadConfirmation) {
      const modal = new RemoteUploadConfirmationDialog(this.app)
      modal.open()
      const userResp = await modal.response()
      switch (userResp.shouldUpload) {
        case undefined:
          return
        case true:
          if (userResp.alwaysUpload) {
            this._settings.showRemoteUploadConfirmation = false
            void this.saveSettings()
          }
          break
        case false:
          await this.pasteImagesLocally(markdownView, editor, note, files, selection)
          return
        default:
          return
      }
    }

    for (const file of files) {
      const pasteId = generatePseudoRandomId()
      void this.uploadFileAndEmbedImgurImage(file, undefined, {
        editor,
        pasteId,
        keepPlaceholderOnFailure: true,
      }).catch(async () => {
        const placeholder = ImgurPlugin.progressTextFor(pasteId)
        let recovered = false
        try {
          recovered = await this.pasteImagesLocally(
            markdownView,
            editor,
            note,
            [file],
            selection,
            placeholder,
          )
        } catch (error) {
          console.error('[Imgur local paste] Unexpected recovery error:', error)
        }
        if (!recovered && note && markdownView.file?.path === note.path) {
          replaceFirstOccurrence(
            editor,
            placeholder,
            '<!-- Imgur upload and local recovery failed -->',
          )
        }
      })
    }
  }

  // Use public Obsidian APIs instead of the internal clipboardManager.handlePaste().
  private async pasteImagesLocally(
    markdownView: MarkdownView,
    editor: Editor,
    note: TFile | null,
    files: File[],
    selection: { from: EditorPosition; to: EditorPosition; document: string },
    failedUploadPlaceholder?: string,
  ): Promise<boolean> {
    if (!note) {
      new Notice('Imgur: open an editable Markdown note to paste an image locally.')
      return false
    }

    const extensions: Record<string, string> = {
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/svg+xml': 'svg',
      'image/avif': 'avif',
      'image/bmp': 'bmp',
      'image/heic': 'heic',
      'image/heif': 'heif',
      'image/tiff': 'tiff',
    }

    let insertionFrom = selection.from
    let insertionTo = selection.to
    let expectedDocument = selection.document
    let savedAll = true
    for (const file of files) {
      try {
        if (markdownView.file?.path !== note.path) {
          new Notice('Imgur: the target note changed; local paste was cancelled.')
          return false
        }

        // Cursor movements are fine, but document edits invalidate saved positions.
        if (!failedUploadPlaceholder && editor.getValue() !== expectedDocument) {
          new Notice('Imgur: the note changed; local paste was cancelled to protect its text.')
          return false
        }

        // A failed remote upload already replaced the selection with its placeholder.
        // Never apply the original selection again, as it may now cover unrelated text.
        if (failedUploadPlaceholder && !editor.getValue().includes(failedUploadPlaceholder)) {
          new Notice('Imgur: upload placeholder was removed; local paste was cancelled.')
          return false
        }

        const mimeType = file.type.toLowerCase()
        const subtype = /^image\/([a-z0-9]{2,6})$/.exec(mimeType)?.[1]
        const extension = extensions[mimeType] ?? subtype
        if (!extension) {
          new Notice(`Imgur: unsupported image format (${mimeType || 'unknown'}).`)
          savedAll = false
          continue
        }

        const originalName = file.name.trim()
        const originalExtension = /\.([a-z0-9]+)$/i.exec(originalName)?.[1]?.toLowerCase()
        const matchingExtensions =
          extension === 'jpg'
            ? ['jpg', 'jpeg']
            : extension === 'tiff'
              ? ['tif', 'tiff']
              : [extension]
        const name =
          originalExtension && matchingExtensions.includes(originalExtension)
            ? originalName
            : `Pasted image ${Date.now()}.${extension}`
        const path = await this.app.fileManager.getAvailablePathForAttachment(name, note.path)
        const saved = await this.app.vault.createBinary(path, await file.arrayBuffer())
        if (markdownView.file?.path !== note.path) {
          new Notice('Imgur: the target note changed before the link could be inserted.')
          return false
        }
        if (!failedUploadPlaceholder && editor.getValue() !== expectedDocument) {
          new Notice('Imgur: the note changed during saving; local paste was cancelled.')
          return false
        }
        const link = this.app.fileManager.generateMarkdownLink(saved, note.path)
        const embed = `${link.startsWith('!') ? '' : '!'}${link}`
        if (failedUploadPlaceholder) {
          const offset = editor.getValue().indexOf(failedUploadPlaceholder)
          if (offset === -1) {
            new Notice('Imgur: upload placeholder disappeared before the link was inserted.')
            return false
          }
          // The placeholder already has a trailing newline.
          editor.replaceRange(
            embed,
            editor.offsetToPos(offset),
            editor.offsetToPos(offset + failedUploadPlaceholder.length),
          )
        } else {
          const replacement = `${embed}\n`
          editor.replaceRange(replacement, insertionFrom, insertionTo)
          insertionFrom = editor.offsetToPos(editor.posToOffset(insertionFrom) + replacement.length)
          insertionTo = insertionFrom
          expectedDocument = editor.getValue()
        }
      } catch (error) {
        savedAll = false
        console.error('[Imgur local paste] Failed to save image:', error)
        new Notice('Imgur: failed to save image locally. Check the developer console.')
      }
    }
    return savedAll
  }
  private customDropEventListener = async (e: DragEvent, _: Editor, markdownView: MarkdownView) => {
    if (e instanceof DragEventCopy) return

    if (!this.imgUploader) {
      ImgurPlugin.showUnconfiguredPluginNotice()
      return
    }

    if (e.dataTransfer.types.length !== 1 || e.dataTransfer.types[0] !== 'Files') {
      return
    }

    // Preserve files before showing modal, otherwise they will be lost from the event
    const { files } = e.dataTransfer

    if (!allFilesAreImages(files)) return

    e.preventDefault()

    if (this._settings.showRemoteUploadConfirmation) {
      const modal = new RemoteUploadConfirmationDialog(this.app)
      modal.open()

      const userResp = await modal.response()
      switch (userResp.shouldUpload) {
        case undefined:
          return
        case true:
          if (userResp.alwaysUpload) {
            this._settings.showRemoteUploadConfirmation = false
            void this.saveSettings()
          }
          break
        case false: {
          markdownView.currentMode.clipboardManager.handleDrop(DragEventCopy.create(e, files))
          return
        }
        default:
          return
      }
    }

    // Adding newline to avoid messing images pasted via default handler
    // with any text added by the plugin
    this.activeEditor.replaceSelection('\n')

    const promises: Promise<any>[] = []
    const filesFailedToUpload: File[] = []
    for (const image of files) {
      const uploadPromise = this.uploadFileAndEmbedImgurImage(image).catch(() => {
        filesFailedToUpload.push(image)
      })
      promises.push(uploadPromise)
    }

    await Promise.all(promises)

    if (filesFailedToUpload.length === 0) {
      return
    }

    markdownView.currentMode.clipboardManager.handleDrop(
      DragEventCopy.create(e, filesFailedToUpload),
    )
  }

  private imgurPluginRightClickHandler = (menu: Menu, editor: Editor, view: MarkdownView) => {
    const localFile = findLocalFileUnderCursor(editor, view)
    if (!localFile) return

    menu.addItem((item) => {
      item
        .setTitle('Upload to Imgur')
        .setIcon('wand')
        .onClick(() => this.doUploadLocalImage({ image: localFile, editor, noteFile: view.file }))
    })
  }

  private async doUploadLocalImage(imageInEditor: LocalImageInEditor) {
    const { image, editor, noteFile } = imageInEditor
    const { file: imageFile, start, end } = image
    const imageUrl = await this.uploadLocalImageFromEditor(editor, imageFile, start, end)
    this.proposeToReplaceOtherLocalLinksIfAny(imageFile, imageUrl, {
      path: noteFile.path,
      startPosition: start,
    })
  }

  private proposeToReplaceOtherLocalLinksIfAny(
    originalLocalFile: TFile,
    remoteImageUrl: string,
    originalReference: { path: string; startPosition: EditorPosition },
  ) {
    const otherReferencesByNote = this.getAllCachedReferencesForFile(originalLocalFile)
    this.removeReferenceToOriginalNoteIfPresent(otherReferencesByNote, originalReference)

    const notesWithSameLocalFile = Object.keys(otherReferencesByNote)
    if (notesWithSameLocalFile.length === 0) return

    this.showLinksUpdateDialog(originalLocalFile, remoteImageUrl, otherReferencesByNote)
  }

  private getAllCachedReferencesForFile(file: TFile) {
    return getAllCachedReferencesForFile(this.app.metadataCache)(file)
  }

  private removeReferenceToOriginalNoteIfPresent = (
    referencesByNote: Record<string, ReferenceCache[]>,
    originalNoteRef: { path: string; startPosition: EditorPosition },
  ) => removeReferenceIfPresent(referencesByNote, originalNoteRef)

  private showLinksUpdateDialog(
    localFile: TFile,
    remoteImageUrl: string,
    otherReferencesByNote: Record<string, ReferenceCache[]>,
  ) {
    const stats = filesAndLinksStatsFrom(otherReferencesByNote)
    const dialogBox = new UpdateLinksConfirmationModal(this.app, localFile.path, stats)
    dialogBox.onDoNotUpdateClick(() => dialogBox.close())
    dialogBox.onDoUpdateClick(() => {
      dialogBox.disableButtons()
      dialogBox.setContent('Working...')
      replaceAllLocalReferencesWithRemoteOne(this.app.vault, otherReferencesByNote, remoteImageUrl)
        .catch((e) => {
          new InfoModal(
            this.app,
            'Error',
            'Unexpected error occurred, check Developer Tools console for details',
          ).open()
          console.error('Something bad happened during links update', e)
        })
        .finally(() => dialogBox.close())
      new Notice(`Updated ${stats.linksCount} links in ${stats.filesCount} files`)
    })
    dialogBox.open()
  }

  private async uploadLocalImageFromEditor(
    editor: Editor,
    file: TFile,
    start: EditorPosition,
    end: EditorPosition,
  ) {
    const arrayBuffer = await this.app.vault.readBinary(file)
    const fileToUpload = new File([arrayBuffer], file.name)
    editor.replaceRange('\n', end, end)
    const imageUrl = await this.uploadFileAndEmbedImgurImage(fileToUpload, {
      ch: 0,
      line: end.line + 1,
    })
    editor.replaceRange(`<!--${editor.getRange(start, end)}-->`, start, end)
    return imageUrl
  }

  private async loadSettings() {
    this._settings = {
      ...DEFAULT_SETTINGS,
      ...((await this.loadData()) as ImgurPluginSettings),
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this._settings)
  }

  override onload() {
    void this.initPlugin()
  }

  private async initPlugin() {
    await this.loadSettings()
    this.addSettingTab(new ImgurPluginSettingsTab(this.app, this))

    this.setupImagesUploader()
    this.setupImgurHandlers()
    this.addResizingCommands()
    this.addUploadLocalCommand()
  }

  setupImagesUploader(): void {
    const uploader = buildUploaderFrom(this._settings)
    this._imgUploader = uploader
    if (!uploader) return

    // eslint-disable-next-line @typescript-eslint/unbound-method
    const originalUploadFunction = uploader.upload
    uploader.upload = function (image: File, albumId?: string) {
      if (!uploader) return
      return originalUploadFunction.call(uploader, fixImageTypeIfNeeded(image), albumId)
    }
  }

  private setupImgurHandlers() {
    this.registerEvent(this.app.workspace.on('editor-paste', this.customPasteEventCallback))
    this.registerEvent(this.app.workspace.on('editor-drop', this.customDropEventListener))
    this.registerEvent(
      this.app.workspace.on('active-leaf-change', (leaf) => {
        const { view } = leaf

        if (view.getViewType() === 'canvas') {
          this.overridePasteHandlerForCanvasView(view as CanvasView)
        }
      }),
    )

    this.registerEvent(this.app.workspace.on('editor-menu', this.imgurPluginRightClickHandler))
  }

  private overridePasteHandlerForCanvasView(view: CanvasView) {
    const originalPasteFn = view.handlePaste
    view.handlePaste = createImgurCanvasPasteHandler(this, originalPasteFn)
  }

  private addResizingCommands() {
    const sizes = ImgurSize.values()
    for (const size of sizes) {
      this.addCommand({
        id: `imgur-resize-${size.suffix}-command`,
        name: `Resize to ${size.description}${size.sizeHint ? ` (${size.sizeHint})` : ''}`,
        editorCheckCallback: editorCheckCallbackFor(size),
      })
    }
  }

  private addUploadLocalCommand() {
    this.addCommand({
      id: 'imgur-upload-local',
      name: 'Upload to Imgur',
      editorCheckCallback: this.editorCheckCallbackForLocalUpload,
    })
  }

  private editorCheckCallbackForLocalUpload = (
    checking: boolean,
    editor: Editor,
    ctx: MarkdownFileInfo,
  ) => {
    const localFile = findLocalFileUnderCursor(editor, ctx)
    if (!localFile) return false
    if (checking) return true

    void this.doUploadLocalImage({ image: localFile, editor, noteFile: ctx.file })
  }

  get authenticatedImgurClient(): AuthenticatedImgurClient | null {
    if (this.imgUploader instanceof ImgurAuthenticatedUploader) {
      return this.imgUploader.client
    }

    return null
  }

  private static showUnconfiguredPluginNotice() {
    const fiveSecondsMillis = 5_000
    new Notice('⚠️ Please configure Client ID for Imgur plugin or disable it', fiveSecondsMillis)
  }

  private async uploadFileAndEmbedImgurImage(
    file: File,
    atPos?: EditorPosition,
    options?: {
      editor?: Editor
      pasteId?: string
      keepPlaceholderOnFailure?: boolean
    },
  ) {
    const pasteId = options?.pasteId ?? generatePseudoRandomId()
    const editor = options?.editor ?? this.activeEditor
    this.insertTemporaryText(pasteId, atPos, editor)

    let imgUrl: string
    try {
      imgUrl = await this.imgUploader.upload(file, this._settings.albumToUpload)
    } catch (e) {
      if (options?.keepPlaceholderOnFailure) {
        console.error('Imgur upload failed; trying local fallback:', e)
      } else if (e instanceof ApiError) {
        this.handleFailedUpload(
          pasteId,
          `Upload failed, remote server returned an error: ${e.message}`,
          editor,
        )
      } else {
        console.error('Failed imgur request: ', e)
        this.handleFailedUpload(pasteId, '⚠️Imgur upload failed, check dev console', editor)
      }
      throw e
    }
    this.embedMarkDownImage(pasteId, imgUrl, editor)
    return imgUrl
  }

  private insertTemporaryText(
    pasteId: string,
    atPos?: EditorPosition,
    editor: Editor = this.activeEditor,
  ) {
    const progressText = ImgurPlugin.progressTextFor(pasteId)
    const replacement = `${progressText}\n`
    if (atPos) {
      editor.replaceRange(replacement, atPos, atPos)
    } else {
      editor.replaceSelection(replacement)
    }
  }

  private static progressTextFor(id: string) {
    return `![Uploading file...${id}]()`
  }

  private embedMarkDownImage(
    pasteId: string,
    imageUrl: string,
    editor: Editor = this.activeEditor,
  ) {
    const progressText = ImgurPlugin.progressTextFor(pasteId)
    const markDownImage = `![](${imageUrl})`

    replaceFirstOccurrence(editor, progressText, markDownImage)
  }

  private handleFailedUpload(
    pasteId: string,
    message: string,
    editor: Editor = this.activeEditor,
  ) {
    const progressText = ImgurPlugin.progressTextFor(pasteId)
    replaceFirstOccurrence(editor, progressText, `<!--${message}-->`)
  }

  private get activeEditor(): Editor {
    const mdView = this.app.workspace.getActiveViewOfType(MarkdownView)
    return mdView.editor
  }
}

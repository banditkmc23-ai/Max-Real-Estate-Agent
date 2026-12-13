/* MAX Agent — room photo copy selection.
   One press sends every photo. Share the files when the browser can, otherwise
   download each file. Never attach room notes, never copy one image at a time,
   and never build a ZIP. */
(function (root) {
  'use strict';

  var SHARE_TOAST = 'แชร์รูปแล้ว';
  var CANCEL_TOAST = 'ยกเลิก';
  var DOWNLOAD_TOAST = 'ดาวน์โหลดรูปแล้ว ถ้า Chrome ถาม ให้อนุญาตดาวน์โหลดหลายไฟล์';
  var PRESS_AGAIN_TOAST = 'กดคัดลอกรูปภาพอีกครั้ง';
  var SHARE_FAILED_DOWNLOAD_TOAST = 'แชร์ไม่สำเร็จ จึงดาวน์โหลดรูปทั้งหมดแทน';
  /* iOS rejects with AbortError both when the user closes the sheet and when the
     sheet never opened. A sheet that never opened rejects almost at once; a person
     takes longer than this to read it and close it. */
  var QUICK_ABORT_MS = 700;

  function orderPhotos(photos) {
    var list = (photos || []).map(function (p, i) { return { p: p, i: i }; });
    list.sort(function (a, b) {
      var ac = a.p && a.p.cover ? 1 : 0;
      var bc = b.p && b.p.cover ? 1 : 0;
      if (ac !== bc) return bc - ac;
      return a.i - b.i;
    });
    return list.map(function (x) { return x.p; });
  }

  /* The room button uses storage order, which already puts the cover first when
     the user set one. */
  function sortByOrder(photos) {
    var list = (photos || []).map(function (p, i) { return { p: p, i: i }; });
    list.sort(function (a, b) {
      var ao = a.p && a.p.order != null ? Number(a.p.order) : (a.p && a.p.ts != null ? Number(a.p.ts) : a.i);
      var bo = b.p && b.p.order != null ? Number(b.p.order) : (b.p && b.p.ts != null ? Number(b.p.ts) : b.i);
      if (ao !== bo) return ao - bo;
      return a.i - b.i;
    });
    return list.map(function (x) { return x.p; });
  }

  function descriptionText(unit) {
    if (!unit || unit.notes == null) return '';
    return String(unit.notes).trim();
  }

  function cleanNamePart(value) {
    return String(value == null ? '' : value).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^\.+/, '').replace(/^_|_$/g, '');
  }

  function extensionForType(type) {
    var t = String(type || '').toLowerCase();
    if (t === 'image/png') return 'png';
    if (t === 'image/webp') return 'webp';
    if (t === 'image/heic') return 'heic';
    if (t === 'image/heif') return 'heif';
    return 'jpg';
  }

  /* Keep the real image type so the file name, the MIME type and the bytes agree.
     A webp or png named .jpg with an image/jpeg type can fail inside the iOS sheet. */
  function shareFileType(blobType) {
    var t = String(blobType || '').toLowerCase();
    return t.indexOf('image/') === 0 ? t : 'image/jpeg';
  }

  function photoFileName(project, room, index, type) {
    var n = index | 0;
    if (n < 0) n = 0;
    var parts = [cleanNamePart(project), cleanNamePart(room)].filter(Boolean);
    return (parts.join('_') || 'photo') + '_' + (n + 1) + '.' + extensionForType(type);
  }

  /* Map a rejected navigator.share() to a phase for selectPhotoCopy.
     abort            the person closed the sheet
     not-allowed      the tap gesture was gone, ask for another press
     in-progress      a share is already open, do nothing
     failed           the sheet never opened (fast AbortError) or any other error */
  function classifyShareError(name, elapsedMs) {
    if (name === 'NotAllowedError') return 'not-allowed';
    if (name === 'InvalidStateError') return 'in-progress';
    if (name === 'AbortError') return (elapsedMs | 0) >= QUICK_ABORT_MS ? 'abort' : 'failed';
    return 'failed';
  }

  function shareStamp(photos) {
    return (photos || []).map(function (p) {
      if (!p) return '';
      var full = p.full && p.full.size ? p.full.size : 0;
      return [p.id || '', p.order == null ? '' : p.order, p.url || '', full].join(':');
    }).join('|');
  }

  /* Share every prepared file with no text. Download only when canShare is
     missing or false, or when the share failed for a reason other than the person
     closing the sheet. NotAllowedError means the click gesture was already gone,
     so ask for another press instead of downloading. */
  function selectPhotoCopy(ctx) {
    ctx = ctx || {};
    var count = ctx.count | 0;
    if (count < 1) return { action: 'none', reason: 'no-photos' };
    var phase = ctx.sharePhase || 'untried';
    if (phase === 'abort') return { action: 'cancel', toast: CANCEL_TOAST, includeText: false, text: '' };
    if (phase === 'in-progress') return { action: 'none', reason: 'in-progress' };
    if (phase === 'not-allowed') return { action: 'retry', toast: PRESS_AGAIN_TOAST, includeText: false, text: '' };
    if (phase === 'failed') return { action: 'download', includeText: false, text: '', toast: SHARE_FAILED_DOWNLOAD_TOAST, count: count };
    if (phase === 'ok') return { action: 'done', via: 'share' };
    if (ctx.canShareFiles && (phase === 'untried' || phase === 'text-failed')) {
      return { action: 'share', includeText: false, text: '' };
    }
    return { action: 'download', includeText: false, text: '', toast: DOWNLOAD_TOAST, count: count };
  }

  var api = {
    SHARE_TOAST: SHARE_TOAST,
    CANCEL_TOAST: CANCEL_TOAST,
    DOWNLOAD_TOAST: DOWNLOAD_TOAST,
    PRESS_AGAIN_TOAST: PRESS_AGAIN_TOAST,
    SHARE_FAILED_DOWNLOAD_TOAST: SHARE_FAILED_DOWNLOAD_TOAST,
    QUICK_ABORT_MS: QUICK_ABORT_MS,
    extensionForType: extensionForType,
    shareFileType: shareFileType,
    classifyShareError: classifyShareError,
    orderPhotos: orderPhotos,
    sortByOrder: sortByOrder,
    descriptionText: descriptionText,
    photoFileName: photoFileName,
    shareStamp: shareStamp,
    selectPhotoCopy: selectPhotoCopy
  };
  root.MAX_PHOTO_COPY = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

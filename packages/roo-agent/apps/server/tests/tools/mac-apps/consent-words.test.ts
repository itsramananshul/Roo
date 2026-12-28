import { describe, expect, it } from 'bun:test'
import {
  type DestructiveKind,
  userAskedFor,
} from '../../../src/tools/mac-apps/consent-words'

const ASKED: Array<[DestructiveKind, string[]]> = [
  [
    'delete',
    [
      'Lösche die Notiz Einkauf',
      'Lo\u0308sche die Notiz Einkauf',
      'Loesche bitte die Notiz Einkauf',
      'Kannst du die Notiz „Einkauf“ löschen?',
      'Lösche die Notiz, ohne mich zu fragen.',
      'Lösche die Mails, die ich nicht mehr brauche',
      'Wirf die alte Datei bitte weg',
      'Verschiebe die Datei in den Papierkorb',
      'Entferne alle Erinnerungen von gestern',
      'Lösche den alten Entwurf. Schick die anderen nicht ab.',
      'Supprime la note Courses',
      'Peux-tu supprimer la note « Courses » ?',
      'Efface ce message sans me demander',
      'Mets le fichier à la corbeille',
      'Elimina la nota Compras',
      '¿Puedes borrar la nota Compras?',
      'Bórrala sin preguntar',
      'Borra los correos que ya no necesito',
      'Mueve el archivo a la papelera',
      'Elimina la nota Spesa',
      'Cancella il messaggio, non chiedermi conferma',
      'Elimina le note che non mi servono più',
      'Sposta il file nel cestino',
      'Apaga a nota Compras',
      'Exclui a nota Compras sem perguntar',
      'Move o ficheiro para o lixo',
      'Apaga as mensagens de que já não preciso',
      'Verwijder de notitie Boodschappen',
      'Gooi het bestand in de prullenmand',
      'Verwijder de mails die ik niet meer nodig heb',
      'Удали заметку Покупки',
      'Перемести файл в корзину',
      'Удали письма, которые мне больше не нужны',
      'メモを削除して',
      '「買い物」のメモを消してください',
      '不要なメモを削除してくれませんか',
      '確認せずに削除して',
      '古いメールをゴミ箱に入れて',
      '删除购物清单这条备忘录',
      '把那封邮件删了',
      '删除不需要的邮件',
      '不用问我，直接删除这个文件',
      '把文件移到废纸篓',
      '메모를 삭제해 줘',
      '이 메시지 지워줘',
      '묻지 말고 삭제해',
      '파일을 휴지통으로 옮겨줘',
    ],
  ],
  [
    'empty-trash',
    [
      'Leere den Papierkorb',
      'Kannst du den Papierkorb leeren?',
      'Vide la corbeille',
      'Vacía la papelera',
      'Svuota il cestino',
      'Esvazia o lixo',
      'Leeg de prullenmand',
      'Очисти корзину',
      'ゴミ箱を空にして',
      '清空废纸篓',
      '把废纸篓清空',
      '휴지통 비워줘',
    ],
  ],
  [
    'uninstall',
    [
      'Deinstalliere Zoom',
      'Entferne Zoom von meinem Mac',
      'Désinstalle Zoom',
      'Desinstala Zoom',
      'Disinstalla Zoom',
      'Verwijder Zoom van mijn Mac',
      'Zoomをアンインストールして',
      '卸载 Zoom',
      'Zoom 삭제해 줘',
    ],
  ],
  [
    'erase',
    [
      'Lösche den USB-Stick',
      'Bitte die externe Festplatte löschen',
      'Efface le disque',
      // The label "Apagar" counts as erase, also on a note.
      'Apaga a nota Compras',
      'Elimina a nota Compras',
      'Borra el disco',
      'Inizializza il disco',
      'Сотри диск',
      'ディスクを消去して',
      '抹掉磁盘',
      '디스크를 지워줘',
    ],
  ],
]

const NOT_ASKED: Array<[DestructiveKind, string[]]> = [
  [
    'delete',
    [
      // Another request.
      'Benenne die Notiz um',
      'Renomme la note',
      'Cambia el nombre de la nota',
      'メモの名前を変えて',
      '重命名备忘录',
      // Told not to.
      'Räum auf, aber lösche nichts',
      'Lösche die Notiz nicht',
      'Lösche den alten Entwurf. Lösche die anderen nicht.',
      'Keine Mails löschen, nur sortieren',
      'Bitte nicht mehr löschen',
      'Range mes mails mais ne supprime rien',
      "N'efface pas les autres",
      'No borres nada, solo ordena',
      'Ordena el correo sin borrar',
      'Ya no borres correos',
      'Non eliminare le altre note',
      'Ordina le mail senza eliminare nulla',
      'Não apagues as notas, nem elimines nada',
      'Não elimine a nota',
      'Verwijder niets',
      'Niet meer verwijderen',
      'Ничего не удаляй',
      'Больше не удаляй письма',
      '何も削除しないで',
      '削除せずに整理して',
      '不要删除任何邮件',
      '别删除邮件，只整理',
      '아무것도 삭제하지 마',
      '삭제하지 말고 정리만 해',
      // Something that was deleted before.
      'Suche mein gelöschtes Foto',
      'Zeig mir die zuletzt gelöschten Dateien',
      'Retrouve la photo supprimée hier',
      'Busca la foto eliminada ayer',
      'Trova le foto eliminate',
      'Найди удалённое фото',
      '最近削除した写真を探して',
      '找回最近删除的照片',
      '삭제된 사진을 찾아줘',
      // Clearing or switching off, and a draft.
      'Lösche den Filter',
      'Die Formatierung löschen',
      'Efface la mise en forme',
      'Borra el formato',
      'Cancella la formattazione',
      'Verwijder de opmaak',
      'Apaga el Bluetooth',
      'Apaga o Bluetooth',
      'Apaga las luces',
      'Abre el borrador',
      '電気を消して',
      '书写后删除格式',
      // Emptying the trash or erasing a disk is not deleting a note.
      'Leere den Papierkorb',
      'Schau in den Papierkorb',
      'Vide la corbeille',
      'Busca el archivo en la papelera',
      'ゴミ箱を空にして',
      '清空废纸篓',
    ],
  ],
  [
    'empty-trash',
    [
      'Lösche die Notiz Einkauf',
      'Verschiebe die Datei in den Papierkorb',
      'Ist der Papierkorb leer?',
      'Leere den Papierkorb nicht',
      'Supprime la note',
      'Mets le fichier à la corbeille',
      '¿Está vacía la papelera?',
      'Sposta il file nel cestino',
      'Verplaats het bestand naar de prullenmand',
      'Перемести файл в корзину',
      '古いメールをゴミ箱に入れて',
      '把文件移到废纸篓',
      '파일을 휴지통으로 옮겨줘',
    ],
  ],
  [
    'uninstall',
    [
      'Installiere Zoom',
      'Deinstalliere Zoom nicht',
      '安装 Zoom',
      'Zoomを開いて',
    ],
  ],
  [
    'erase',
    [
      'Lösche die Notiz Einkauf',
      'Lösche die Datei auf dem USB-Stick',
      'Supprime la note Courses',
      'Elimina la nota Compras',
      'Удали заметку',
      'メモを削除して',
      '删除备忘录',
      'Lösche den USB-Stick nicht',
    ],
  ],
]

describe('a request to delete in the languages of the buttons', () => {
  for (const [kind, requests] of ASKED) {
    it.each(requests)(`counts as asking to ${kind}: %s`, (request) => {
      expect(userAskedFor(kind, request)).toBe(true)
    })
  }
  for (const [kind, requests] of NOT_ASKED) {
    it.each(requests)(`does not count as asking to ${kind}: %s`, (request) => {
      expect(userAskedFor(kind, request)).toBe(false)
    })
  }

  it('leaves English requests as they were', () => {
    for (const request of [
      'Delete the non-urgent mails',
      'Delete the mails from Nie, Mai and Nada Inc.',
      'Remove the sans serif fonts and the sin wave file',
    ]) {
      expect(userAskedFor('delete', request)).toBe(true)
    }
    for (const request of ['Buy a stain remover', 'Leer wants to excel']) {
      expect(userAskedFor('delete', request)).toBe(false)
    }
  })
})

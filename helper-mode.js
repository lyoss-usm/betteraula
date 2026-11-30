/**
 * helper-mode.js — Better Aula
 * IIFE Module: BA.HelperMode
 *
 * Responsabilidad: herramientas para ayudantes y profesores ("Modo ayudante").
 * Se activa desde el panel (clave `helperMode` en chrome.storage.local) y agrega
 * un botón "Pegar lista" en estas páginas de Moodle:
 *
 *   - Vista simple de un ítem (grade/report/singleview): llena nota y comentario.
 *   - Informe del calificador con edición activada (grade/report/grader):
 *     llena la columna del ítem elegido.
 *   - Agregar/quitar usuarios de un grupo (group/members.php): selecciona
 *     en "Posibles miembros" a las personas de la lista.
 *   - Entregas de una tarea (mod/assign/view.php?action=grading): marca las
 *     filas de la lista para usar las acciones masivas de Moodle.
 *
 * Reglas:
 *   - Solo modifica valores que ya están en pantalla. Nunca guarda, envía ni
 *     aprieta botones de Moodle: eso lo hace la persona.
 *   - No hace peticiones de red ni guarda la lista pegada ni datos de
 *     estudiantes: todo vive en la pestaña mientras el diálogo está abierto.
 *
 * Carga: document_idle, DESPUÉS de panel-ui.js
 */
(function (BA) {

  var STORAGE_KEY = 'helperMode';
  var MAX_LISTED = 25; /* Máximo de elementos que se muestran por lista en el resultado */

  // ------------------------------------------------------------------
  // Identificadores: correos y RUT / Número de ID
  // ------------------------------------------------------------------

  /* Normaliza RUT o Número de ID: minúsculas, sin puntos, guiones ni espacios */
  function _normId(s) {
    return String(s).toLowerCase().replace(/[\s.\-]/g, '');
  }

  function _isEmail(s) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s).trim());
  }

  /* ¿Parece un identificador? (correo, RUT o número con al menos 4 dígitos) */
  function _isIdLike(s) {
    var t = String(s).trim();
    if (!t) return false;
    if (_isEmail(t)) return true;
    var n = _normId(t);
    return n.length >= 5 && n.length <= 15 && /^[0-9a-z]+$/.test(n) && /\d{4,}/.test(n);
  }

  /* Variantes de búsqueda para un identificador pegado */
  function _keyVariants(raw) {
    var t = String(raw).trim().toLowerCase();
    if (_isEmail(t)) return [t];
    var n = _normId(t);
    var out = [n];
    /* RUT con dígito verificador ("12.345.678-9"): probar también sin él */
    if (/-\s*[0-9k]$/.test(t)) out.push(n.slice(0, -1));
    return out;
  }

  /* Claves que identifican a la persona de una fila (texto de la fila u opción) */
  function _rowKeys(text) {
    var keys = [];
    String(text).toLowerCase().split(/[\s(),;:|\/<>\[\]]+/).forEach(function (tok) {
      tok = tok.replace(/^[^0-9a-z]+|[^0-9a-z]+$/g, '');
      if (!tok) return;
      if (_isEmail(tok)) { keys.push(tok); return; }
      var n = _normId(tok);
      if (n.length < 5 || n.length > 15 || !/^[0-9a-z]+$/.test(n) || !/\d{4,}/.test(n)) return;
      keys.push(n);
      if (/-[0-9k]$/.test(tok)) keys.push(n.slice(0, -1));
    });
    return keys;
  }

  /* Palabras de un nombre: sin tildes, minúsculas, sin iniciales sueltas */
  function _nameTokens(s) {
    return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
      .split(/[^a-z]+/).filter(function (w) { return w.length >= 2; });
  }

  /* ¿Parece un nombre? (al menos dos palabras y sin dígitos) */
  function _isNameLike(s) {
    return !/\d/.test(s) && _nameTokens(s).length >= 2;
  }

  /* Índice para emparejar: claves (correo, RUT, ID) → posiciones de targets[],
     y las palabras del nombre de cada target (cada target tiene .text y .name) */
  function _buildIndex(targets) {
    var index = {};
    var names = [];
    var withoutKeys = 0;
    targets.forEach(function (t, i) {
      var keys = _rowKeys(t.text);
      names.push(_nameTokens(t.name || ''));
      if (!keys.length && !names[i].length) withoutKeys++;
      keys.forEach(function (k) {
        if (!index[k]) index[k] = [];
        if (index[k].indexOf(i) === -1) index[k].push(i);
      });
    });
    return { map: index, names: names, withoutKeys: withoutKeys };
  }

  /* Retorna las posiciones que calzan con lo pegado: por correo/RUT/ID, o por
     nombre (todas las palabras pegadas están en el nombre de la fila, sin
     importar el orden ni las tildes: "Ana Rojas" calza con "ANA MARÍA ROJAS PEÑA") */
  function _lookup(index, raw) {
    if (_isIdLike(raw)) {
      var variants = _keyVariants(raw);
      for (var i = 0; i < variants.length; i++) {
        if (index.map[variants[i]]) return index.map[variants[i]];
      }
      return [];
    }
    var words = _nameTokens(raw);
    if (words.length < 2) return [];
    var hits = [];
    index.names.forEach(function (name, j) {
      if (words.every(function (w) { return name.indexOf(w) !== -1; })) hits.push(j);
    });
    return hits;
  }

  /* Texto de un elemento con un espacio entre cada nodo de texto: textContent
     junta celdas vecinas ("Ana Rojas12.345.678-9ana@usm.cl") y rompe el
     emparejamiento. */
  function _textOf(el) {
    if (!el) return '';
    var parts = [];
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) parts.push(walker.currentNode.nodeValue);
    return parts.join(' ');
  }

  function _cleanText(el) {
    return el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }

  /* Nombre del estudiante de una fila: el enlace a su perfil (o la primera
     celda), sin el círculo de iniciales ni textos ocultos */
  function _nameOf(tr) {
    if (!tr) return '';
    var cell = tr.querySelector('a[href*="/user/view.php"]') || tr.querySelector('th, td');
    if (!cell) return '';
    var clone = cell.cloneNode(true);
    clone.querySelectorAll('.userinitials, .sr-only, .accesshide, .visually-hidden').forEach(function (n) {
      n.remove();
    });
    return _textOf(clone);
  }

  // ------------------------------------------------------------------
  // Lectura de la lista pegada
  // ------------------------------------------------------------------

  /* Lista de personas (grupos, entregas): todo lo que parezca correo, RUT o
     ID; si una línea no tiene ninguno, se usan los nombres que traiga */
  function _parseIdList(text) {
    var ids = [];
    var ignored = [];
    text.split(/\r?\n/).forEach(function (line) {
      if (!line.trim()) return;
      var cells = line.split(/[\t,;]+/);
      var found = false;
      cells.forEach(function (cell) {
        cell.split(/\s+/).forEach(function (part) {
          if (_isIdLike(part)) { ids.push(part.trim()); found = true; }
        });
      });
      if (!found) {
        cells.forEach(function (cell) {
          if (_isNameLike(cell)) { ids.push(cell.trim()); found = true; }
        });
      }
      if (!found) ignored.push(line.trim());
    });
    return { ids: ids, ignored: ignored };
  }

  var GRADE_RE = /^-?\d+(?:[.,]\d+)?$/;

  /* Lista de notas: identificador, nota y comentario opcional por línea */
  function _parseGradeList(text) {
    var rows = [];
    var ignored = [];
    text.split(/\r?\n/).forEach(function (line) {
      if (!line.trim()) return;
      var key = null, grade = '', feedback = '';

      if (line.indexOf('\t') !== -1 || line.indexOf(';') !== -1) {
        /* Copiado desde Excel/Sheets (tabs) o CSV con punto y coma */
        var cells = line.split(line.indexOf('\t') !== -1 ? '\t' : ';').map(function (c) { return c.trim(); });
        var k = -1;
        for (var i = 0; i < cells.length; i++) {
          if (_isIdLike(cells[i])) { k = i; break; }
        }
        /* Sin correo ni RUT: usar la primera celda que parezca un nombre */
        for (var j = 0; k === -1 && j < cells.length; j++) {
          if (_isNameLike(cells[j])) k = j;
        }
        if (k !== -1) {
          key = cells[k];
          grade = cells[k + 1] || '';
          feedback = cells.slice(k + 2).join(' ').trim();
        }
      } else {
        /* "correo nota comentario", "correo,nota,comentario" o "Nombre Apellido nota" */
        var m = line.trim().match(/^(\S+?)[\s,]+(-?\d+(?:[.,]\d+)?)(?:[\s,]+(.*))?$/);
        if (!(m && _isIdLike(m[1]))) {
          m = line.trim().match(/^([^\d,]+?)[\s,]+(-?\d+(?:[.,]\d+)?)(?:[\s,]+(.*))?$/);
          if (m && !_isNameLike(m[1])) m = null;
        }
        if (m) {
          key = m[1];
          grade = m[2];
          feedback = (m[3] || '').trim();
        }
      }

      if (!key || (grade && !GRADE_RE.test(grade)) || (!grade && !feedback)) {
        ignored.push(line.trim());
        return;
      }
      rows.push({ key: key, grade: grade.replace(',', '.'), feedback: feedback });
    });
    return { rows: rows, ignored: ignored };
  }

  // ------------------------------------------------------------------
  // Detección de la página
  // ------------------------------------------------------------------
  var _gradeNameRe = /^finalgrade_(\d+)_(\d+)$/;
  var _graderNameRe = /^grade\[(\d+)\]\[(\d+)\]$/;

  function _path() {
    return location.pathname.replace(/\/+$/, '');
  }

  /* Sin modo de edición, Moodle muestra las notas como texto (sin casillas) */
  function _editingOff() {
    return !document.body.classList.contains('editing') &&
           !!document.querySelector('.editmode-switch-form');
  }

  function _detect() {
    var path = _path();

    if (/\/grade\/report\/singleview\/index\.php$/.test(path)) {
      var fields = document.querySelectorAll('[name^="finalgrade_"]');
      var items = {}, users = {};
      fields.forEach(function (el) {
        var m = _gradeNameRe.exec(el.name);
        if (m) { items[m[1]] = true; users[m[2]] = true; }
      });
      /* Vista de un ítem con varios estudiantes (no la vista de un estudiante) */
      if (Object.keys(items).length === 1 && Object.keys(users).length > 1) return 'singleview';
      var view = new URLSearchParams(location.search).get('item');
      return (!fields.length && view !== 'user' && _editingOff()) ? 'needsEditing' : null;
    }

    if (/\/grade\/report\/grader\/index\.php$/.test(path)) {
      if (document.querySelector('[name^="grade["]')) return 'grader';
      return _editingOff() ? 'needsEditing' : null;
    }

    if (/\/group\/members\.php$/.test(path)) {
      return document.getElementById('addselect') ? 'groups' : null;
    }

    if (/\/mod\/assign\/view\.php$/.test(path)) {
      return document.querySelector('[name="selectedusers"]') ? 'submissions' : null;
    }

    return null;
  }

  // ------------------------------------------------------------------
  // Recolección de filas en pantalla
  // ------------------------------------------------------------------

  function _rowText(el, uid) {
    var tr = el.closest('tr') ||
             (uid ? document.querySelector('tr[data-uid="' + uid + '"]') : null);
    return { tr: tr, text: _textOf(tr) };
  }

  /* Vista simple: una fila por estudiante */
  function _singleviewTargets() {
    var targets = [];
    document.querySelectorAll('[name^="finalgrade_"]').forEach(function (el) {
      var m = _gradeNameRe.exec(el.name);
      if (!m) return;
      var r = _rowText(el, m[2]);
      targets.push({
        uid: m[2],
        tr: r.tr,
        text: r.text,
        name: _nameOf(r.tr),
        grade: el,
        feedback: document.querySelector('[name="feedback_' + m[1] + '_' + m[2] + '"]')
      });
    });
    return targets;
  }

  /* Calificador: ítems disponibles (columnas con casillas editables) */
  function _graderItems() {
    var seen = {};
    var items = [];
    document.querySelectorAll('[name^="grade["]').forEach(function (el) {
      var m = _graderNameRe.exec(el.name);
      if (!m || seen[m[2]]) return;
      seen[m[2]] = true;
      var th = document.querySelector('th[data-itemid="' + m[2] + '"]');
      var label = th ? _cleanText(th.querySelector('.gradeitemheader') || th) : '';
      if (label.length > 60) label = label.slice(0, 57) + '…';
      items.push({ id: m[2], label: label || ('Ítem ' + m[2]) });
    });
    return items;
  }

  function _graderTargets(itemId) {
    var targets = [];
    document.querySelectorAll('[name^="grade["]').forEach(function (el) {
      var m = _graderNameRe.exec(el.name);
      if (!m || m[2] !== itemId) return;
      var r = _rowText(el, m[1]);
      targets.push({
        uid: m[1],
        tr: r.tr,
        text: r.text,
        name: _nameOf(r.tr),
        grade: el,
        feedback: document.querySelector('[name="feedback[' + m[1] + '][' + itemId + ']"]')
      });
    });
    return targets;
  }

  // ------------------------------------------------------------------
  // Marcas visuales en la página de Moodle (se limpian en cada aplicación)
  // ------------------------------------------------------------------
  var MARKS = ['ba-helper-filled', 'ba-helper-row', 'ba-helper-attention'];

  function _clearMarks() {
    MARKS.forEach(function (cls) {
      document.querySelectorAll('.' + cls).forEach(function (el) { el.classList.remove(cls); });
    });
  }

  function _setValue(el, value) {
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.classList.add('ba-helper-filled');
  }

  /* Solo casillas de texto habilitadas (las escalas son <select>: no se tocan) */
  function _editable(el) {
    return !!el && el.tagName !== 'SELECT' && !el.disabled && !el.readOnly;
  }

  // ------------------------------------------------------------------
  // Acciones
  // Cada una retorna { lines: [texto], lists: [{ title, items }] }
  // ------------------------------------------------------------------

  /* Pegar notas (Vista simple y calificador) */
  function _applyGrades(text, targets, saveLabel) {
    var parsed = _parseGradeList(text);
    var index = _buildIndex(targets);
    var res = { lines: [], lists: [] };

    if (!parsed.rows.length) {
      res.lines.push('No encontré líneas con un nombre, correo o RUT y una nota.');
      res.lists.push({ title: 'Líneas sin leer', items: parsed.ignored });
      return res;
    }

    var notFound = [], ambiguous = [], locked = [], repeated = [];
    var byName = 0;
    var done = {};   /* posición → true: se llenó */
    var seen = {};   /* posición → true: estaba en la lista (aunque no se llenara) */
    var filled = 0;

    parsed.rows.forEach(function (row) {
      var hits = _lookup(index, row.key);
      if (!hits.length) { notFound.push(row.key); return; }
      if (hits.length > 1) { ambiguous.push(row.key); return; }
      var t = targets[hits[0]];
      if (seen[hits[0]]) repeated.push(row.key);
      seen[hits[0]] = true;
      if (!_isIdLike(row.key)) byName++;

      var touched = false;
      if (row.grade) {
        if (_editable(t.grade)) { _setValue(t.grade, row.grade); touched = true; }
        else { locked.push(row.key); return; }
      }
      if (row.feedback && _editable(t.feedback)) { _setValue(t.feedback, row.feedback); touched = true; }
      if (touched) {
        if (!done[hits[0]]) filled++;
        done[hits[0]] = true;
        if (t.tr) t.tr.classList.add('ba-helper-row');
      }
    });

    var missing = targets.length - Object.keys(seen).length;
    res.lines.push('Llené ' + filled + ' estudiante(s) a partir de ' + parsed.rows.length + ' línea(s) leídas (marcados en verde).');
    if (filled) res.lines.push('Todavía no se guarda nada: revisa y aprieta «' + saveLabel + '» de Moodle.');
    if (byName) res.lines.push(byName + ' emparejado(s) por nombre: revisa que sean las personas correctas.');
    if (missing > 0) res.lines.push(missing + ' de los ' + targets.length + ' estudiantes de esta página no estaban en tu lista y quedaron igual.');
    if (notFound.length) {
      res.lines.push('Solo se llenan los estudiantes que se ven en esta página: si faltan, elige mostrar todos (abajo de la tabla) y vuelve a pegar.');
    }
    if (index.withoutKeys === targets.length && targets.length) {
      res.lines.push('No pude leer nombres, correos ni Número de ID en la tabla, así que no puedo emparejar.');
    }

    res.lists.push({ title: 'No están en esta página', items: notFound });
    res.lists.push({ title: 'Calzan con más de un estudiante (no se llenaron)', items: ambiguous });
    res.lists.push({ title: 'Casilla bloqueada, con escala o no editable', items: locked });
    res.lists.push({ title: 'Repetidos en tu lista (quedó el último)', items: repeated });
    res.lists.push({ title: 'Líneas sin leer', items: parsed.ignored });
    return res;
  }

  /* Seleccionar posibles miembros de un grupo */
  function _applyGroups(text) {
    var res = { lines: [], lists: [] };
    var add = document.getElementById('addselect');
    var current = document.getElementById('removeselect');
    var parsed = _parseIdList(text);

    if (!parsed.ids.length) {
      res.lines.push('No encontré nombres, correos ni RUT en la lista.');
      return res;
    }

    var options = Array.prototype.slice.call(add.options).filter(function (o) { return !o.disabled; });
    /* Texto de cada opción: "NOMBRE APELLIDOS (RUT, correo) (n.º grupos)" */
    var targets = options.map(function (o) {
      return { opt: o, text: o.textContent, name: o.textContent.split('(')[0] };
    });
    var index = _buildIndex(targets);

    var members = current
      ? Array.prototype.slice.call(current.options).map(function (o) {
          return { text: o.textContent, name: o.textContent.split('(')[0] };
        })
      : [];
    var memberIndex = _buildIndex(members);

    var picked = {};
    var notFound = [], ambiguous = [], already = [];
    var byName = 0;

    parsed.ids.forEach(function (id) {
      var hits = _lookup(index, id);
      if (hits.length === 1) {
        picked[hits[0]] = true;
        if (!_isIdLike(id)) byName++;
        return;
      }
      if (hits.length > 1) { ambiguous.push(id); return; }
      if (_lookup(memberIndex, id).length) { already.push(id); return; }
      notFound.push(id);
    });

    options.forEach(function (o, i) { o.selected = !!picked[i]; });
    add.dispatchEvent(new Event('change', { bubbles: true }));

    var count = Object.keys(picked).length;
    res.lines.push('Seleccioné ' + count + ' persona(s) en «Posibles miembros».');
    if (count) {
      res.lines.push('Todavía no se agrega nadie: revisa la selección y aprieta «◄ Añadir».');
      var btn = document.getElementById('add');
      if (btn) btn.classList.add('ba-helper-attention');
      add.classList.add('ba-helper-filled');
    }
    if (byName) res.lines.push(byName + ' emparejado(s) por nombre: revisa que sean las personas correctas.');
    if (!options.length && add.options.length) {
      res.lines.push('Moodle no está mostrando la lista completa de posibles miembros (pasa con cursos grandes). Usa el buscador de la lista para acotarla y vuelve a pegar.');
    }
    var search = document.getElementById('addselect_searchtext');
    if (search && search.value.trim() && notFound.length) {
      res.lines.push('El buscador de «Posibles miembros» está filtrando la lista: bórralo si faltan personas.');
    }

    res.lists.push({ title: 'No aparecen en posibles miembros', items: notFound });
    res.lists.push({ title: 'Ya están en el grupo', items: already });
    res.lists.push({ title: 'Calzan con más de una persona (no se seleccionaron)', items: ambiguous });
    res.lists.push({ title: 'Líneas sin nombre, correo ni RUT', items: parsed.ignored });
    return res;
  }

  /* Marcar entregas para las acciones masivas */
  function _applySubmissions(text) {
    var res = { lines: [], lists: [] };
    var parsed = _parseIdList(text);

    if (!parsed.ids.length) {
      res.lines.push('No encontré nombres, correos ni RUT en la lista.');
      return res;
    }

    var boxes = Array.prototype.slice.call(document.querySelectorAll('[name="selectedusers"]'));
    var targets = boxes.map(function (box) {
      var tr = box.closest('tr');
      return { box: box, tr: tr, text: _textOf(tr), name: _nameOf(tr) };
    });
    var index = _buildIndex(targets);

    var picked = {};
    var notFound = [], ambiguous = [];
    var byName = 0;
    parsed.ids.forEach(function (id) {
      var hits = _lookup(index, id);
      if (hits.length === 1) {
        picked[hits[0]] = true;
        if (!_isIdLike(id)) byName++;
      } else if (hits.length > 1) ambiguous.push(id);
      else notFound.push(id);
    });

    /* click() en vez de .checked para que Moodle actualice sus acciones masivas */
    targets.forEach(function (t, i) {
      var want = !!picked[i];
      if (t.box.disabled) return;
      if (t.box.checked !== want) t.box.click();
      if (want && t.tr) t.tr.classList.add('ba-helper-row');
    });

    var count = Object.keys(picked).length;
    res.lines.push('Marqué ' + count + ' fila(s) y desmarqué el resto.');
    if (count) res.lines.push('Ahora usa las acciones masivas de Moodle (Extender, Mensaje, Descargar…).');
    if (byName) res.lines.push(byName + ' emparejado(s) por nombre: revisa que sean las personas correctas.');
    if (notFound.length) {
      res.lines.push('En pantalla hay ' + targets.length + ' fila(s). Si faltan personas, revisa los filtros y que «Por página» esté en «Todos».');
    }
    if (index.withoutKeys === targets.length && targets.length) {
      res.lines.push('No pude leer nombres, correos ni Número de ID en la tabla, así que no puedo emparejar.');
    }

    res.lists.push({ title: 'No aparecen en esta tabla', items: notFound });
    res.lists.push({ title: 'Calzan con más de una fila (no se marcaron)', items: ambiguous });
    res.lists.push({ title: 'Líneas sin nombre, correo ni RUT', items: parsed.ignored });
    return res;
  }

  // ------------------------------------------------------------------
  // Textos de cada página
  // ------------------------------------------------------------------
  var MODES = {
    singleview: {
      button: 'Pegar notas',
      title: 'Pegar notas',
      help: 'Una línea por estudiante: nombre (esta tabla solo muestra nombres), correo o RUT, la nota y, si quieres, un comentario. Puedes copiar las columnas directo desde Excel o Sheets.',
      placeholder: 'Ana Rojas\t87\tBuen informe\nana.rojas@usm.cl\t87\n12.345.678-9\t64,5',
      action: 'Llenar notas'
    },
    grader: {
      button: 'Pegar notas',
      title: 'Pegar notas en una columna',
      help: 'Elige el ítem y pega una línea por estudiante: correo, RUT/Número de ID o nombre, y la nota. Solo se llenan los estudiantes de esta página.',
      placeholder: 'ana.rojas@usm.cl\t87\n12.345.678-9\t64,5',
      action: 'Llenar columna'
    },
    groups: {
      button: 'Agregar desde lista',
      title: 'Seleccionar personas para este grupo',
      help: 'Pega correos, RUT o nombres, uno por línea (también sirven separados por comas o una columna de Excel).',
      placeholder: 'ana.rojas@usm.cl\n12.345.678-9',
      action: 'Seleccionar'
    },
    submissions: {
      button: 'Seleccionar desde lista',
      title: 'Marcar entregas desde una lista',
      help: 'Pega correos, RUT o nombres, uno por línea. Se marcan esas filas (y se desmarca el resto) para usar Extender, Mensaje o Descargar.',
      placeholder: 'ana.rojas@usm.cl\n12.345.678-9',
      action: 'Marcar filas'
    },
    /* Vista simple o calificador con el modo de edición apagado: solo un aviso */
    needsEditing: {
      button: 'Pegar notas',
      title: 'Activa el modo de edición',
      help: 'Moodle solo muestra casillas para escribir notas con el «Modo de edición» activado (el interruptor arriba a la derecha). Actívalo: la página se recarga y este botón ya te deja pegar la lista.'
    }
  };

  // ------------------------------------------------------------------
  // UI: botón flotante + diálogo (Shadow DOM, aislado de Moodle)
  // ------------------------------------------------------------------
  var UI_CSS = [
    '*, *::before, *::after { box-sizing: border-box; }',
    ':host { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }',
    /* z-index 1035: sobre la barra inferior de Moodle (#sticky-footer, 1020) y
       bajo los modales y cajones laterales (1040+). right/bottom los ajusta _place(). */
    '.wrap { position: fixed; right: 20px; bottom: 20px; z-index: 1035; display: flex; flex-direction: column; align-items: flex-end; gap: 10px;',
    '  transition: right .2s ease, bottom .2s ease; }',
    '.launcher { display: flex; align-items: center; gap: 8px; padding: 10px 16px; border: none; border-radius: 999px;',
    '  background: #2563eb; color: #fff; font-size: 13px; font-weight: 600; cursor: pointer; box-shadow: 0 6px 18px rgba(0,0,0,.22); }',
    '.launcher:hover { background: #1d4ed8; }',
    '.launcher:focus-visible, button:focus-visible, select:focus-visible, textarea:focus-visible { outline: 2px solid #93c5fd; outline-offset: 2px; }',
    '.dialog { display: none; width: 400px; max-width: calc(100vw - 40px); max-height: calc(100vh - 110px); overflow-y: auto;',
    '  background: #fff; color: #1f2937; border: 1px solid rgba(0,0,0,.1); border-radius: 14px; box-shadow: 0 12px 40px rgba(0,0,0,.25); padding: 16px; }',
    '.dialog.open { display: block; }',
    '.head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }',
    '.title { font-size: 15px; font-weight: 700; margin: 0; }',
    '.tag { font-size: 10px; font-weight: 700; letter-spacing: .6px; text-transform: uppercase; color: #6b7280; }',
    '.x { width: 28px; height: 28px; border: none; border-radius: 8px; background: rgba(0,0,0,.05); color: #6b7280; font-size: 16px; cursor: pointer; }',
    '.x:hover { background: rgba(0,0,0,.1); }',
    '.help { font-size: 12.5px; line-height: 1.45; color: #4b5563; margin: 0 0 10px; }',
    'label.field { display: block; font-size: 12px; color: #6b7280; margin-bottom: 4px; }',
    'select, textarea { width: 100%; font: inherit; font-size: 13px; color: inherit; background: transparent; border: 1px solid #d1d5db; border-radius: 8px; padding: 7px 9px; }',
    'select { margin-bottom: 10px; }',
    'textarea { min-height: 140px; resize: vertical; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }',
    '.row { display: flex; gap: 8px; margin-top: 10px; }',
    '.primary { flex: 1; padding: 8px; border: none; border-radius: 8px; background: #2563eb; color: #fff; font-size: 13px; font-weight: 600; cursor: pointer; }',
    '.primary:hover { background: #1d4ed8; }',
    '.secondary { padding: 8px 12px; border: 1px solid #d1d5db; border-radius: 8px; background: transparent; color: inherit; font-size: 13px; cursor: pointer; }',
    '.result { margin-top: 12px; font-size: 12.5px; line-height: 1.45; }',
    '.result p { margin: 0 0 6px; }',
    '.result details { margin-top: 6px; border-top: 1px solid rgba(0,0,0,.08); padding-top: 6px; }',
    '.result summary { cursor: pointer; font-weight: 600; color: #b45309; }',
    '.result ul { margin: 6px 0 0; padding-left: 18px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; word-break: break-all; }',
    '.note { margin-top: 10px; font-size: 11px; color: #9ca3af; }',

    /* Modo oscuro */
    '.dark .dialog { background: #161823; color: #e5e7eb; border-color: rgba(255,255,255,.1); color-scheme: dark; }',
    '.dark .help { color: #9ca3af; }',
    '.dark select, .dark textarea, .dark .secondary { border-color: rgba(255,255,255,.18); }',
    '.dark select option { background: #1f2937; color: #f9fafb; }',
    '.dark .x { background: rgba(255,255,255,.08); color: #9ca3af; }',
    '.dark .result details { border-top-color: rgba(255,255,255,.08); }',
    '.dark .result summary { color: #fbbf24; }',
    '.dark .note { color: #6b7280; }'
  ].join('\n');

  var _host = null;
  var _ui = null;   /* referencias a elementos del diálogo */
  var _mode = null;

  // ------------------------------------------------------------------
  // Ubicación del botón: esquina inferior derecha, pero sin tapar lo que
  // Moodle fija ahí (barra inferior con «Guardar» o acciones masivas, fila de
  // promedios del calificador, cajón lateral de bloques...).
  // ------------------------------------------------------------------
  var GAP = 20;
  var _placeTimer = null;
  var _spacer = null;

  /* Elemento fijo (fixed/sticky) que contiene a `el`, o null si no estorba */
  function _obstacleBox(el, cache) {
    var W = document.documentElement.clientWidth;
    var H = window.innerHeight;
    for (var n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      /* getAttribute y no n.id: en un <form> con un campo name="id" (el
         calificador lo tiene), form.id devuelve ese campo y no un texto */
      var nid = n.getAttribute('id') || '';
      if (n === _host || nid.indexOf('ba-') === 0) return null; /* Better Aula */
      var pos = cache.get(n);
      if (pos === undefined) {
        pos = getComputedStyle(n).position;
        cache.set(n, pos);
      }
      if (pos === 'fixed' || pos === 'sticky') {
        var r = n.getBoundingClientRect();
        /* Capas que cubren casi toda la pantalla (fondos de modales): no se esquivan */
        if (r.width > W * 0.6 && r.height > H * 0.5) return null;
        return r;
      }
    }
    return null;
  }

  function _place() {
    if (!_ui) return;
    var W = document.documentElement.clientWidth;
    var H = window.innerHeight;
    var lw = _ui.launcher.offsetWidth || 180;
    var lh = _ui.launcher.offsetHeight || 36;
    var right = GAP, bottom = GAP;
    var cache = new Map();

    /* Se revisa el área que ocuparía el botón; si algo fijo la tapa, se sube
       (barras) o se corre a la izquierda (cajones altos), y se vuelve a revisar
       por si hay otra cosa encima (p. ej. la fila de promedios sobre la barra). */
    for (var pass = 0; pass < 5; pass++) {
      var moved = false;
      [4, lw / 2, lw - 4].forEach(function (dx) {
        [4, lh / 2, lh - 4].forEach(function (dy) {
          var x = W - right - dx, y = H - bottom - dy;
          if (x < 0 || y < 0) return;
          document.elementsFromPoint(x, y).forEach(function (el) {
            var r = _obstacleBox(el, cache);
            if (!r) return;
            if (r.height > H * 0.5) {
              var nr = Math.round(W - r.left + GAP);
              if (nr > right && nr < W - lw) { right = nr; moved = true; }
            } else {
              var nb = Math.round(H - r.top + 12);
              if (nb > bottom && nb < H - lh) { bottom = nb; moved = true; }
            }
          });
        });
      });
      if (!moved) break;
    }

    _ui.wrap.style.right = right + 'px';
    _ui.wrap.style.bottom = bottom + 'px';
    _ui.dialog.style.maxHeight = Math.max(200, H - bottom - lh - 90) + 'px';

    /* Espacio al final del contenido para que, al llegar abajo del todo, el
       botón no tape la última fila (p. ej. la casilla «Excluir»). En Aula el
       que se desplaza es #page, por eso va dentro de #region-main. */
    var holder = document.getElementById('region-main') || document.body;
    if (!_spacer || _spacer.parentNode !== holder) {
      if (_spacer) _spacer.remove();
      _spacer = document.createElement('div');
      _spacer.id = 'ba-helper-spacer';
      _spacer.setAttribute('aria-hidden', 'true');
      holder.appendChild(_spacer);
    }
    _spacer.style.height = (lh + bottom - GAP + 16) + 'px';
  }

  /* Moodle anima su barra inferior y los cajones: recalcular cuando se asientan */
  function _schedulePlace() {
    clearTimeout(_placeTimer);
    _placeTimer = setTimeout(_place, 150);
  }

  function _el(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text) el.textContent = text;
    return el;
  }

  function _mount(mode) {
    if (_host) return;
    var cfg = MODES[mode];
    _mode = mode;

    _host = document.createElement('div');
    _host.id = 'ba-helper-host';
    document.body.appendChild(_host);
    var shadow = _host.attachShadow({ mode: 'open' });

    var style = document.createElement('style');
    style.textContent = UI_CSS;
    shadow.appendChild(style);

    var wrap = _el('div', 'wrap');
    var dialog = _el('div', 'dialog');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-label', cfg.title);

    var head = _el('div', 'head');
    var titles = _el('div');
    titles.appendChild(_el('div', 'tag', 'Modo ayudante'));
    titles.appendChild(_el('h2', 'title', cfg.title));
    var close = _el('button', 'x', '×');
    close.type = 'button';
    close.setAttribute('aria-label', 'Cerrar');
    head.appendChild(titles);
    head.appendChild(close);
    dialog.appendChild(head);

    dialog.appendChild(_el('p', 'help', cfg.help));

    var launcher = _el('button', 'launcher', cfg.button);
    launcher.type = 'button';
    launcher.setAttribute('aria-expanded', 'false');

    wrap.appendChild(dialog);
    wrap.appendChild(launcher);
    shadow.appendChild(wrap);

    _ui = { wrap: wrap, dialog: dialog, launcher: launcher, area: null, result: null, item: null };

    launcher.addEventListener('click', function () { _toggleDialog(); });
    close.addEventListener('click', function () { _toggleDialog(false); });
    dialog.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.stopPropagation(); _toggleDialog(false); }
    });

    _place();
    [600, 1500].forEach(function (ms) { setTimeout(_place, ms); });
    window.addEventListener('resize', _schedulePlace);
    document.addEventListener('scroll', _schedulePlace, { capture: true, passive: true }); /* #page, no window */
    document.addEventListener('transitionend', _schedulePlace, true);
    document.addEventListener('change', _schedulePlace, true); /* p. ej. acciones masivas al marcar filas */

    if (!cfg.action) return; /* Solo aviso (needsEditing) */

    var itemSelect = null;
    if (mode === 'grader') {
      var lbl = _el('label', 'field', 'Ítem de calificación');
      lbl.setAttribute('for', 'ba-helper-item');
      itemSelect = _el('select');
      itemSelect.id = 'ba-helper-item';
      _graderItems().forEach(function (it) {
        var opt = _el('option', null, it.label);
        opt.value = it.id;
        itemSelect.appendChild(opt);
      });
      dialog.appendChild(lbl);
      dialog.appendChild(itemSelect);
    }

    var area = _el('textarea');
    area.setAttribute('aria-label', 'Lista para pegar');
    area.placeholder = cfg.placeholder;
    area.spellcheck = false;
    dialog.appendChild(area);

    var row = _el('div', 'row');
    var apply = _el('button', 'primary', cfg.action);
    apply.type = 'button';
    var clear = _el('button', 'secondary', 'Limpiar');
    clear.type = 'button';
    row.appendChild(apply);
    row.appendChild(clear);
    dialog.appendChild(row);

    var result = _el('div', 'result');
    result.setAttribute('aria-live', 'polite');
    dialog.appendChild(result);

    dialog.appendChild(_el('p', 'note',
      'La lista no se guarda ni sale de tu navegador. Better Aula no guarda ni envía nada a Moodle por ti.'));

    _ui.area = area;
    _ui.result = result;
    _ui.item = itemSelect;

    clear.addEventListener('click', function () {
      area.value = '';
      result.textContent = '';
      _clearMarks();
      area.focus();
    });
    apply.addEventListener('click', _run);
  }

  function _unmount() {
    if (!_host) return;
    window.removeEventListener('resize', _schedulePlace);
    document.removeEventListener('scroll', _schedulePlace, true);
    document.removeEventListener('transitionend', _schedulePlace, true);
    document.removeEventListener('change', _schedulePlace, true);
    clearTimeout(_placeTimer);
    if (_spacer) { _spacer.remove(); _spacer = null; }
    _clearMarks();
    _host.remove();
    _host = null;
    _ui = null;
  }

  function _toggleDialog(force) {
    if (!_ui) return;
    var open = typeof force === 'boolean' ? force : !_ui.dialog.classList.contains('open');
    _ui.dialog.classList.toggle('open', open);
    _ui.launcher.setAttribute('aria-expanded', open ? 'true' : 'false');
    _ui.wrap.classList.toggle('dark', document.documentElement.classList.contains('ba-dark-mode'));
    _place();
    if (open && _ui.area) _ui.area.focus();
  }

  function _run() {
    var text = _ui.area.value;
    _clearMarks();
    var res;
    if (!text.trim()) {
      res = { lines: ['Pega primero la lista.'], lists: [] };
    } else if (_mode === 'singleview') {
      res = _applyGrades(text, _singleviewTargets(), 'Guardar');
    } else if (_mode === 'grader') {
      var itemId = _ui.item ? _ui.item.value : '';
      res = itemId
        ? _applyGrades(text, _graderTargets(itemId), 'Guardar cambios')
        : { lines: ['No hay ítems editables en esta página.'], lists: [] };
    } else if (_mode === 'groups') {
      res = _applyGroups(text);
    } else {
      res = _applySubmissions(text);
    }
    _renderResult(res);
  }

  function _renderResult(res) {
    var box = _ui.result;
    box.textContent = '';
    res.lines.forEach(function (line) { box.appendChild(_el('p', null, line)); });
    res.lists.forEach(function (list) {
      if (!list.items || !list.items.length) return;
      var det = _el('details');
      det.appendChild(_el('summary', null, list.title + ' (' + list.items.length + ')'));
      var ul = _el('ul');
      list.items.slice(0, MAX_LISTED).forEach(function (it) { ul.appendChild(_el('li', null, it)); });
      if (list.items.length > MAX_LISTED) ul.appendChild(_el('li', null, '… y ' + (list.items.length - MAX_LISTED) + ' más'));
      det.appendChild(ul);
      box.appendChild(det);
    });
  }

  // ------------------------------------------------------------------
  // Activación según la preferencia
  // ------------------------------------------------------------------
  var _enabled = false;

  function _sync() {
    if (!_enabled) { _unmount(); return; }
    var mode = _detect();
    if (mode) _mount(mode);
  }

  /* Control del panel (sección "Modo ayudante") */
  function hydrate(value, shadow) {
    if (!shadow) return;
    var el = shadow.getElementById('ba-helper-toggle');
    if (el) el.checked = !!value;
  }

  function _bindPanel() {
    var shadow = BA.PanelUI && BA.PanelUI.getShadow ? BA.PanelUI.getShadow() : null;
    if (!shadow) return;
    var el = shadow.getElementById('ba-helper-toggle');
    if (!el) return;
    el.addEventListener('change', function () {
      var patch = {};
      patch[STORAGE_KEY] = el.checked;
      chrome.storage.local.set(patch);
    });
  }

  function _init() {
    _bindPanel();

    chrome.storage.local.get([STORAGE_KEY], function (res) {
      _enabled = !!res[STORAGE_KEY];
      _sync();
      /* Algunas tablas terminan de armarse después de document_idle */
      if (_enabled && !_host) setTimeout(_sync, 1500);
    });

    chrome.storage.onChanged.addListener(function (changes, ns) {
      if (ns !== 'local' || !changes[STORAGE_KEY]) return;
      _enabled = !!changes[STORAGE_KEY].newValue;
      _sync();
    });
  }

  BA.HelperMode = {
    hydrate: hydrate,
    /* Expuesto para pruebas: lectura de listas y emparejamiento */
    _parseGradeList: _parseGradeList,
    _parseIdList: _parseIdList,
    _rowKeys: _rowKeys,
    _keyVariants: _keyVariants
  };

  try {
    _init();
  } catch (e) {
    /* Nunca romper la página de Moodle por un cambio de estructura */
  }

})(window.BetterAula = window.BetterAula || {});

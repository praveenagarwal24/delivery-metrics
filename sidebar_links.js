'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');

const FILE = path.join(__dirname, 'public', 'sidebar-custom.json');
let nextId = 1;

function load() {
  try {
    const items = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (Array.isArray(items)) {
      items.forEach(function (it) { if (it.id >= nextId) nextId = it.id + 1; });
      return items;
    }
  } catch (e) { /* missing or corrupt — start fresh */ }
  return [];
}

function save(items) {
  fs.writeFileSync(FILE, JSON.stringify(items, null, 2) + '\n');
}

function mount(app, sidebarAccess) {
  // ensure file exists
  if (!fs.existsSync(FILE)) save([]);
  else load(); // set nextId

  app.get('/api/sidebar/links', function (req, res) {
    var items = load().filter(function (it) { return !it.hidden; });
    res.json(items);
  });

  app.post('/api/sidebar/links', express.json({ limit: '8kb' }), function (req, res) {
    var email = req.session && req.session.user && req.session.user.email;
    if (!email || sidebarAccess.indexOf(email) < 0) return res.status(403).json({ error: 'Not authorized' });
    var b = req.body || {};
    var title = b.title, href = b.href, group = b.group;
    if (!title || !href || !group) return res.status(400).json({ error: 'title, href, group required' });
    var items = load();
    var row = { id: nextId++, title: String(title).trim(), href: String(href).trim(), grp: String(group).trim().toLowerCase(), created_by: email };
    items.push(row);
    save(items);
    console.log('[sidebar-links] added "' + row.title + '" (' + row.grp + ') by ' + email);
    res.json(row);
  });

  app.delete('/api/sidebar/links/:id', function (req, res) {
    var email = req.session && req.session.user && req.session.user.email;
    if (!email || sidebarAccess.indexOf(email) < 0) return res.status(403).json({ error: 'Not authorized' });
    var id = Number(req.params.id);
    var items = load();
    var found = false;
    items.forEach(function (it) { if (it.id === id) { it.hidden = true; found = true; } });
    if (!found) return res.status(404).json({ error: 'Not found' });
    save(items);
    console.log('[sidebar-links] hidden #' + id + ' by ' + email);
    res.json({ ok: true });
  });
}

module.exports = { mount };

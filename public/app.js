(function () {
  var btn = document.querySelector('.menu-btn');
  var nav = document.getElementById('nav');
  if (btn && nav) {
    btn.addEventListener('click', function () {
      var open = nav.classList.toggle('open');
      btn.setAttribute('aria-expanded', open);
      btn.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    });
  }
  document.querySelectorAll('[data-profile-image]').forEach(function (image) {
    image.addEventListener('error', function () {
      image.hidden = true;
      var fallback = image.nextElementSibling;
      if (fallback && fallback.hasAttribute('data-profile-fallback')) fallback.hidden = false;
    });
  });
  document.querySelectorAll('.profile-menu').forEach(function (menu) {
    document.addEventListener('click', function (event) {
      if (!menu.contains(event.target)) menu.open = false;
    });
  });
  document.querySelectorAll('[data-ride-card-link]').forEach(function (card) {
    card.addEventListener('click', function (event) {
      if (event.target.closest('a,button,form,input,select,textarea,summary')) return;
      window.location.href = card.getAttribute('data-ride-card-link');
    });
    card.addEventListener('keydown', function (event) {
      if (event.target !== card || (event.key !== 'Enter' && event.key !== ' ')) return;
      event.preventDefault();
      window.location.href = card.getAttribute('data-ride-card-link');
    });
  });
  document.querySelectorAll('.pw-toggle').forEach(function (t) {
    t.addEventListener('click', function () {
      var input = t.parentNode.querySelector('input');
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      t.textContent = show ? 'Hide' : 'Show';
      t.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    });
  });

  document.querySelectorAll('[data-state-select]').forEach(function (stateSelect) {
    var key = stateSelect.getAttribute('data-state-select');
    var districtSelect = document.querySelector('[data-district-select="' + key + '"]');
    if (!districtSelect) return;
    function filterDistricts() {
      var state = stateSelect.value;
      Array.prototype.forEach.call(districtSelect.options, function (option, index) {
        if (index === 0) return;
        var visible = !state || option.getAttribute('data-state') === state;
        option.hidden = !visible;
        option.disabled = !visible;
      });
      var selected = districtSelect.options[districtSelect.selectedIndex];
      if (selected && selected.disabled) districtSelect.value = '';
    }
    stateSelect.addEventListener('change', filterDistricts);
    filterDistricts();
  });

  document.querySelectorAll('form').forEach(function (form) {
    if (form.hasAttribute('data-register-form')) return;
    form.noValidate = true;
    function fieldError(field, message) {
      var host = field.closest('label') || field.parentElement || form;
      var error = Array.prototype.find.call(host.children, function (child) { return child.hasAttribute('data-client-error'); });
      if (!error) {
        error = document.createElement('small');
        error.className = 'field-error';
        error.setAttribute('data-client-error', '');
        error.setAttribute('role', 'alert');
        host.appendChild(error);
      }
      error.textContent = message;
      field.classList.add('invalid');
      field.setAttribute('aria-invalid', 'true');
    }
    function clearFieldError(field) {
      field.classList.remove('invalid');
      field.removeAttribute('aria-invalid');
      var host = field.closest('label') || field.parentElement || form;
      var error = Array.prototype.find.call(host.children, function (child) { return child.hasAttribute('data-client-error'); });
      if (error) error.remove();
    }
    function validationMessage(field) {
      var validity = field.validity;
      var label = field.closest('label');
      var fieldName = label ? Array.prototype.filter.call(label.childNodes, function (node) { return node.nodeType === 3; })
        .map(function (node) { return node.textContent.trim(); }).filter(Boolean).join(' ') : '';
      if (!fieldName) fieldName = (field.name || field.getAttribute('aria-label') || field.placeholder || 'This field')
        .replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').replace(/^\w/, function (letter) { return letter.toUpperCase(); });
      if (validity.valueMissing) return fieldName + ' is required.';
      if (validity.typeMismatch) return field.type === 'email' ? 'Enter a valid email address.' : 'Enter a valid value.';
      if (validity.patternMismatch) return field.name === 'phone' ? 'Enter exactly 10 digits.' : 'Use the required format.';
      if (validity.tooShort) return 'Enter at least ' + field.minLength + ' characters.';
      if (validity.rangeUnderflow) return 'Choose a value on or after ' + (field.min || 'the minimum') + '.';
      if (validity.rangeOverflow) return 'Choose a value no greater than ' + (field.max || 'the maximum') + '.';
      return 'Please check this field.';
    }
    form.addEventListener('submit', function (event) {
      var fields = Array.prototype.slice.call(form.querySelectorAll('input:not([type="hidden"]),select,textarea'))
        .filter(function (field) { return !field.disabled && field.type !== 'button' && field.type !== 'submit'; });
      var firstInvalid = null;
      fields.forEach(function (field) {
        clearFieldError(field);
        if (!field.checkValidity()) {
          fieldError(field, validationMessage(field));
          if (!firstInvalid) firstInvalid = field;
        }
      });
      if (firstInvalid) {
        event.preventDefault();
        form.dataset.validationAttempted = 'true';
        firstInvalid.focus();
      }
    });
    form.addEventListener('input', function (event) {
      if (event.target.matches('input,select,textarea')) clearFieldError(event.target);
    });
    form.addEventListener('change', function (event) {
      if (event.target.matches('input,select,textarea')) clearFieldError(event.target);
    });
  });

  var confirmDialog = document.createElement('dialog');
  confirmDialog.className = 'confirm-dialog';
  confirmDialog.setAttribute('aria-labelledby', 'confirm-title');
  confirmDialog.innerHTML = '<div class="confirm-dialog__icon" aria-hidden="true">?</div><h2 id="confirm-title">Please confirm</h2><p data-confirm-message></p><div class="confirm-dialog__actions"><button type="button" class="btn ghost" data-confirm-cancel>Go back</button><button type="button" class="btn" data-confirm-accept>Continue</button></div>';
  document.body.appendChild(confirmDialog);
  var confirmMessage = confirmDialog.querySelector('[data-confirm-message]');
  var confirmForm = null;
  var approvedForms = new WeakSet();
  confirmDialog.querySelector('[data-confirm-cancel]').addEventListener('click', function () { confirmDialog.close(); });
  confirmDialog.querySelector('[data-confirm-accept]').addEventListener('click', function () {
    if (!confirmForm) return;
    var form = confirmForm;
    confirmForm = null;
    approvedForms.add(form);
    confirmDialog.close();
    form.requestSubmit();
  });
  confirmDialog.addEventListener('close', function () { confirmForm = null; });
  document.addEventListener('submit', function (event) {
    var form = event.target.closest('form[data-confirm]');
    if (!form || approvedForms.has(form)) return;
    event.preventDefault();
    confirmForm = form;
    confirmMessage.textContent = form.getAttribute('data-confirm');
    confirmDialog.showModal();
  }, true);

  if (document.querySelector('[data-booking-id], [data-offered-ride-id], [data-pending-request-count]')) {
    function requestRow(request) {
      var row = document.createElement('div');
      row.className = 'req';
      row.setAttribute('data-request-id', request.id);
      var person = document.createElement('div');
      person.className = 'req-person';
      if (request.passenger.photo) {
        var photo = document.createElement('img');
        photo.className = 'contact-avatar';
        photo.src = request.passenger.photo;
        photo.alt = request.passenger.name;
        photo.addEventListener('error', function () {
          photo.remove();
          person.insertBefore(makeFallback(request.passenger.name), person.firstChild);
        });
        person.appendChild(photo);
      } else person.appendChild(makeFallback(request.passenger.name));
      var details = document.createElement('div');
      var name = document.createElement('strong');
      name.textContent = request.passenger.name;
      var seats = document.createElement('small');
      seats.textContent = request.seats + ' seat(s)' + (request.total != null ? ' · Fare ₹' + request.total : '') + (request.passengerAdvance != null ? ' · Advance ₹' + request.passengerAdvance : '') + (request.driverCommission != null ? ' · Driver fee ₹' + request.driverCommission : '');
      details.appendChild(name);
      details.appendChild(seats);
      if (request.passenger.email) {
        var email = document.createElement('a');
        email.href = 'mailto:' + request.passenger.email;
        email.textContent = request.passenger.email;
        details.appendChild(email);
      }
      if (request.passenger.phone) {
        var phone = document.createElement('a');
        phone.href = 'tel:' + request.passenger.phone;
        phone.textContent = request.passenger.phone;
        details.appendChild(phone);
      }
      person.appendChild(details);
      var status = document.createElement('span');
      status.className = 'tag ' + request.status;
      status.setAttribute('data-request-status', '');
      status.textContent = request.status === 'in_progress' ? 'Active Rides' : request.status;
      row.appendChild(person);
      row.appendChild(status);
      if (request.status === 'pending' || request.status === 'driver_payment_pending') {
        ['accept', 'decline'].forEach(function (action) {
          var form = document.createElement('form');
          form.method = 'post';
          form.action = '/booking/' + encodeURIComponent(request.id) + '/' + action;
          form.setAttribute('data-confirm', action === 'accept' ? 'Accept this ride booking?' : 'Reject this ride booking?');
          var button = document.createElement('button');
          button.type = 'submit';
          button.className = action === 'accept' ? 'btn small' : 'btn small ghost';
          button.textContent = action === 'accept' ? (request.status === 'driver_payment_pending' ? 'Pay 10% commission' : 'Accept & pay 10%') : 'Reject';
          form.appendChild(button);
          row.appendChild(form);
        });
      }
      return row;
    }

    function makeFallback(name) {
      var fallback = document.createElement('span');
      fallback.className = 'contact-avatar contact-avatar-fallback';
      fallback.textContent = (name || 'P').charAt(0).toUpperCase();
      return fallback;
    }

    function syncBookingList(list) {
      if (!list) return;
      var cards = list.querySelectorAll('.ride[data-booking-id]');
      var empty = list.querySelector('[data-booking-empty]');
      var group = list.getAttribute('data-booking-list');
      var count = document.querySelector('[data-group-count="' + group + '"]');
      var summary = document.querySelector('[data-summary-count="' + group + '"]');
      if (count) count.textContent = cards.length;
      if (summary) summary.textContent = cards.length;
      if (!cards.length && !empty) {
        empty = document.createElement('div');
        empty.className = 'booking-empty';
        empty.setAttribute('data-booking-empty', '');
        var icon = document.createElement('span');
        icon.className = 'booking-empty__icon';
        icon.textContent = '+';
        var message = document.createElement('p');
        message.textContent = group === 'in_progress' ? 'No active rides' : 'No ' + group + ' bookings';
        empty.appendChild(icon);
        empty.appendChild(message);
        list.appendChild(empty);
      } else if (cards.length && empty) empty.remove();
    }

    function pollRideUpdates() {
      fetch('/my-rides/updates', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
        .then(function (response) { if (!response.ok) throw new Error('Update unavailable'); return response.json(); })
        .then(function (data) {
          var badge = document.querySelector('[data-pending-request-count]');
          if (badge) {
            var pendingCount = Number(data.pendingRequestCount) || 0;
            badge.textContent = pendingCount;
            badge.hidden = pendingCount === 0;
          }
          (data.booked || []).forEach(function (booking) {
            var card = document.querySelector('[data-booking-id="' + CSS.escape(booking.id) + '"]');
            var status = card && card.querySelector('[data-booking-status]');
            if (!status) return;
            var statusLabel = booking.status === 'in_progress' ? 'Active Rides' : booking.status;
            var statusChanged = status.textContent !== statusLabel;
            if (statusChanged) {
              status.className = 'tag ' + booking.status;
              status.textContent = statusLabel;
            }
            var group = booking.status === 'pending' ? 'pending'
              : ['confirmed', 'in_progress'].includes(booking.status) ? 'in_progress' : null;
            var destination = group && document.querySelector('[data-booking-list="' + group + '"]');
            var previous = card.parentElement;
            if (destination && previous !== destination) destination.appendChild(card);
            else if (!destination && ['completed', 'declined', 'cancelled', 'expired'].includes(booking.status)) card.remove();
            syncBookingList(previous);
            syncBookingList(destination);
            if (statusChanged && booking.status !== 'pending' && booking.status !== 'confirmed') {
              var cancel = card.querySelector('form[action$="/cancel"]');
              if (cancel) cancel.remove();
            }
          });
          (data.requests || []).forEach(function (request) {
            var card = document.querySelector('[data-request-id="' + CSS.escape(request.id) + '"]');
            if (!card) {
              var ride = document.querySelector('[data-offered-ride-id="' + CSS.escape(request.rideId) + '"]');
              var list = ride && ride.querySelector('[data-ride-requests]');
              if (!list) return;
              var empty = list.querySelector('[data-booking-empty]');
              if (empty) empty.remove();
              card = requestRow(request);
              list.appendChild(card);
            } else {
              var status = card.querySelector('[data-request-status]');
              var statusLabel = request.status === 'in_progress' ? 'Active Rides' : request.status;
              if (['completed', 'declined', 'cancelled', 'expired'].includes(request.status)) {
                var requestList = card.parentElement;
                card.remove();
                if (!requestList.querySelector('.req')) {
                  var emptyMessage = document.createElement('p');
                  emptyMessage.className = 'muted';
                  emptyMessage.textContent = 'No current booking requests.';
                  requestList.appendChild(emptyMessage);
                }
                return;
              }
              if (!status || status.textContent === statusLabel) return;
              var updatedRow = requestRow(request);
              card.replaceWith(updatedRow);
            }
          });
        }).catch(function () {});
    }

    window.setInterval(pollRideUpdates, 3000);
  }

  var signup = document.querySelector('[data-register-form]');
  if (signup) {
    var phone = signup.querySelector('[name="phone"]');
    var password = signup.querySelector('[name="password"]');
    var photo = signup.querySelector('[data-profile-photo]');
    var photoData = signup.querySelector('[data-photo-data]');
    var phoneError = signup.querySelector('[data-phone-error]');
    var passwordError = signup.querySelector('[data-password-error]');
    var photoError = signup.querySelector('[data-photo-error]');
    var nameError = signup.querySelector('[data-name-error]');
    var emailError = signup.querySelector('[data-email-error]');
    signup.addEventListener('submit', function (event) {
      event.preventDefault();
      phoneError.textContent = /^\d{10}$/.test(phone.value) ? '' : 'Enter exactly 10 digits.';
      passwordError.textContent = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9\s]).{8,}$/.test(password.value)
        ? '' : 'Use 8+ characters with uppercase, lowercase, a number and a symbol.';
      var file = photo.files && photo.files[0];
      photoError.textContent = !file ? 'Please choose a profile photo.'
        : !/^image\/(png|jpeg|webp)$/.test(file.type) ? 'Choose a PNG, JPG or WEBP image.'
        : file.size > 2 * 1024 * 1024 ? 'Photo must be smaller than 2 MB.' : '';
      var name = signup.querySelector('[name="name"]');
      var email = signup.querySelector('[name="email"]');
      nameError.textContent = name.value.trim() ? '' : 'Please enter your full name.';
      emailError.textContent = email.value.trim() && email.validity.typeMismatch ? 'Please enter a valid email address.'
        : !email.value.trim() ? 'Please enter your email address.' : '';
      phone.classList.toggle('invalid', !!phoneError.textContent);
      password.classList.toggle('invalid', !!passwordError.textContent);
      photo.classList.toggle('invalid', !!photoError.textContent);
      name.classList.toggle('invalid', !!nameError.textContent);
      email.classList.toggle('invalid', !!emailError.textContent);
      if (phoneError.textContent || passwordError.textContent || photoError.textContent || nameError.textContent || emailError.textContent) {
        return;
      }
      var reader = new FileReader();
      reader.onload = function () { photoData.value = reader.result; HTMLFormElement.prototype.submit.call(signup); };
      reader.onerror = function () { photoError.textContent = 'Could not read this photo. Please choose it again.'; };
      reader.readAsDataURL(file);
    });
    phone.addEventListener('input', function () { phoneError.textContent = ''; phone.classList.remove('invalid'); });
    password.addEventListener('input', function () { passwordError.textContent = ''; password.classList.remove('invalid'); });
    photo.addEventListener('change', function () { photoError.textContent = ''; photo.classList.remove('invalid'); });
    signup.querySelector('[name="name"]').addEventListener('input', function () { nameError.textContent = ''; this.classList.remove('invalid'); });
    signup.querySelector('[name="email"]').addEventListener('input', function () { emailError.textContent = ''; this.classList.remove('invalid'); });
  }
})();

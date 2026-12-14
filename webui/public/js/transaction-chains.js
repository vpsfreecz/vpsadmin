(function() {
	function chainIcon(state) {
		var img = $("<img>");
		var src;

		switch (state) {
			case 'staged':
			case 'queued':
				return $('<span class="theme-image">').append(
					img.attr({ src: 'template/icons/light/transact_pending.gif', alt: '', class: 'theme-image-light' }),
					$('<img>').attr({ src: 'template/icons/dark/transact_pending.svg', alt: '', class: 'theme-image-dark noprint' })
				);

			case "done":
				src = "transact_ok.png";
				break;

			case 'failed':
				src = "transact_fail.png";
				break;

			default:
				src = "transact_fail.png";
				break;
		}

		return img.attr('src', 'template/icons/' + src);
	}

	function chainConcernLink(obj) {
		switch (obj[0]) {
			case 'Vps':
				return '<a href="?page=adminvps&action=info&veid='+ obj[1] +'">'+ obj[1] +'</a>';

			case 'User':
				return '<a href="?page=adminm&action=edit&id='+ obj[1] +'">'+ obj[1] +'</a>';

			case 'UserPayment':
				return '<a href="?page=redirect&to=payset&from=payment&id='+ obj[1] +'">'+ obj[1] +'</a>';

			case 'RegistrationRequest':
				return '<a href="?page=adminm&action=request_details&id='+ obj[1] +'&type=registration">'+ obj[1] +'</a>';

			case 'ChangeRequest':
				return '<a href="?page=adminm&action=request_details&id='+ obj[1] +'&type=change">'+ obj[1] +'</a>';

			case 'Outage':
				return '<a href="?page=outage&action=show&id='+ obj[1] +'">'+ obj[1] +'</a>';

			case 'SecurityAdvisory':
				return '<a href="?page=security_advisory&action=show&id='+ obj[1] +'">'+ obj[1] +'</a>';

			case 'Export':
				return '<a href="?page=export&action=edit&export='+ obj[1] +'">'+ obj[1] +'</a>';

			case 'DnsZone':
				return '<a href="?page=dns&action=zone_show&id='+ obj[1] +'">'+ obj[1] +'</a>';

			case 'HostIpAddress':
				return '<a href="?page=redirect&to=ip_address&from=host_ip_address&id='+ obj[1] +'">'+ obj[1] +'</a>';

			default:
				return obj[1];
		}
	}

	function escapeHtml(value) {
		return $('<span>').text(value).html();
	}

	function chainConcernClass(chain, obj) {
		if (chain.concerns.labels && chain.concerns.labels[obj[0]])
			return escapeHtml(chain.concerns.labels[obj[0]]);

		var klassMap = {
			SecurityAdvisory: 'Security advisory',
			Vps: 'VPS'
		};

		if (klassMap[obj[0]])
			return escapeHtml(klassMap[obj[0]]);

		return escapeHtml(obj[0]);
	}

	function chainConcerns(chain) {
		if (!chain.concerns || chain.concerns.objects.length == 0)
			return '---';

		switch (chain.concerns.type) {
			case 'affect':
				return chainConcernClass(chain, chain.concerns.objects[0]) + ' ' + chainConcernLink(chain.concerns.objects[0]);

			case 'transform':
				if (chain.concerns.objects.length < 2)
					return '---';

				var src = chain.concerns.objects[0];
				var dst = chain.concerns.objects[1];

				return chainConcernClass(chain, src) + ' ' + chainConcernLink(src) + ' -> ' + chainConcernLink(dst);

			default:
				return 'Unknown';
		}
	}

	function setProgress(row, chain) {
		row.attr('data-transaction-chain-progress', chain.progress);
		row.removeClass().addClass(chain.state);
		row.find('.transaction-percent').text(Math.round((100.0 / chain.size) * chain.progress) + '\u00a0%');
		row.find('.transaction-icon').empty().append(chainIcon(chain.state));
	}

	function createChainRow(chain) {
		var row = $('<tr>').attr('data-transaction-chain-id', chain.id).append(
			$('<td>').append($('<a>').attr('href', '?page=transactions&chain=' + chain.id).text(chain.id)),
			$('<td>').append(
				$('<div class="transaction-concerns">').html(chainConcerns(chain)),
				$('<div class="transaction-action">').text(chain.label)
			),
			$('<td>').append($('<div class="transaction-progress">').append(
				$('<span class="transaction-percent">'), $('<span class="transaction-icon">')
			))
		);
		setProgress(row, chain);

		return row.hide();
	}

	function addChains(table, chains, num) {
		var header = table.find('th').parent();

		for(var i = num - 1; i >= 0; i--) {
			var row = createChainRow(chains.itemAt(i));

			header.after(row);
			row.fadeIn({
				duration: "slow",
				start: function(){ this.style.display = 'table-row'; }
			});
		}
	}

	function checkChanges(table, chains, from) {
		if (from >= chains.length)
			return;

		var i = from;

		table.find('tr:has(td)').slice(-1 * (10 - from)).each(function() {
			var row = $(this);
			var chain = chains.itemAt(i++);

			if (row.attr('data-transaction-chain-progress') != chain.progress || !row.hasClass(chain.state))
				setProgress(row, chain);
		});
	}

	function updateChains(api) {
		var table = $('#transactions table').has('th.transaction-progress-heading');
		if (!table.length)
			return;

		api.transaction_chain.list({limit: 10}, function(c, chains) {
			if (chains.length == 0)
				return;

			var last = chains.last();
			var count = 0;
			var rows = table.find('tr:has(td)');
			var removeNum = rows.length;
			var addNum = 0;
			var foundCommon = false;

			rows.each(function() {
				removeNum -= 1;
				count += 1;

				if (this.getAttribute("data-transaction-chain-id") == last.id) {
					//console.log("found common chain", last.id);
					foundCommon = true;
					return false;
				}
			});

			if (foundCommon) {
				addNum = removeNum > 0 ? removeNum : chains.length - count;
			} else {
				removeNum = rows.length;
				addNum = chains.length;
			}

			if (removeNum > 0) {
				//console.log("will remove", removeNum, "elements");

				table.find('tr').slice(-1 * removeNum).fadeOut(500, function() {
					this.remove();
				});

				setTimeout(function() {
					addChains(table, chains, addNum);
					checkChanges(table, chains, addNum);

				}, 500);

			} else if (addNum > 0) {
				addChains(table, chains, addNum);
				checkChanges(table, chains, 0);

			} else {
				checkChanges(table, chains, 0);
			}

			//return;
			chainTimeout = setTimeout(function() {
				updateChains(api);
			}, 3000);
		});
	}

	api.after('authenticated', function() {
		chainTimeout = setTimeout(function() {
			updateChains(api);
		}, 1000);
	});
})();

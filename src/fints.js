import { FinTSClient, FinTSConfig } from '@schroeer-haren/lib-fints';
// import { FinTSClient, FinTSConfig } from 'lib-fints';

import { getLogger } from './logger.js';
const log = getLogger('fints');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class FinTSHandler {
    #config;
    constructor({
        user,
        pin,
        blz,
        url,
        pid,
        bank,
    },
        saveBankingInfoCallback,
    ) {
        this.user = user;
        this.pin = pin;
        this.blz = blz;
        this.fintsUrl = url;
        this.pid = pid;
        this.ver = '1.0';
        this.bankAbr = bank;


        this.saveCallback = saveBankingInfoCallback;

        if (!this.user || !this.pin) {
            throw new Error(`${this.bankAbr}_USER and ${this.bankAbr}_PIN must be set`);
        }

        this.client = null;
        this.#config = null;

        this.bankName = null;

        this.tanMethod = null;
        this.tanFirstPollWaitMs = 2000;
        this.tanPollIntervalMs = 2000;
        this.tanMaxPolls = 150;
    }

    async connect(bankConn) {
        if (bankConn) {
            this.#config = FinTSConfig.fromBankingInformation(
                this.pid,
                this.ver,
                bankConn,
                this.user,
                this.pin,
            );
        } else {
            this.#config = FinTSConfig.forFirstTimeUse(
                this.pid,
                this.ver,
                this.fintsUrl,
                this.blz,
                this.user,
                this.pin
            );
        }

        this.client = new FinTSClient(this.#config);

        await this.#processRespone(
            await this.client.synchronize(),
            ref => this.client.synchronizeWithTan(ref),
            'Login'
        );

        this.#selectTanMethod();

        if (this.tanMethod || !this.client.config.bankingInformation.upd?.bankAccounts) {
            await this.#processRespone(
                await this.client.synchronize(),
                ref => this.client.synchronizeWithTan(ref),
                'Login'
            );
        }

        if (!Array.isArray(this.client.config.bankingInformation.upd?.bankAccounts)) {
            throw new Error(`No FinTS account information returned for ${this.bankAbr}`);
        }

        this.bankName = this.getBank();

        log.info('FinTS connected')

        if (!bankConn) {
            await this.saveCallback(this.#config.bankingInformation);
        }
    }

    #selectTanMethod() {
        const methods = this.client.config.availableTanMethods ?? [];

        const method = methods.find(
            method => method.isDecoupled === true
        );

        if (!method) {
            this.tanMethod = null;

            log.info(`${this.bankAbr}: No decoupled TAN method available, continuing without selectong one`);

            return;
        }

        this.tanMethod = method;

        this.client.selectTanMethod(
            method.id
        );

        const decoupled = method.decoupled;
        this.tanFirstPollWaitMs = (decoupled?.waitingSecondsBeforeFirstStatusRequest ?? method.waitBeforeNextPoll ?? 4) * 1000;
        this.tanPollIntervalMs = (decoupled?.waitingSecondsBetweenStatusRequests ?? method.waitBeforeNextPoll ?? 2) * 1000;
        this.tanMaxPolls = decoupled?.maxStatusRequests ?? method.decoupledMaxPollNumber ?? 150;
    }

    getBank() {
        this.#checkConnection();
        let response = this.client.config.bankingInformation.bpd.bankName;
        return response;
    }

    getBankAbr() {
        this.#checkConnection();
        return this.bankAbr;
    }

    async #processRespone(response, withTan, reason) {
        if (!response) {
            throw new Error('Empty FinTS response');
        }

        if (response.requiresTan) {
            const method = this.client.config.selectedTanMethod ?? this.tanMethod;

            if (method?.isDecoupled !== true) {
                throw new Error(`${this.bankAbr} required TAN approval for ${reason}, but no supported decouped TAN method is selected`);
            }

            response = await this.#handleDecoupledTan(response, withTan, reason);
        }

        if (!response?.success || response.requiresTan) {
            const errors = (response?.bankAnswers ?? [])
                .map(answer =>
                    `${answer.code}: ${answer.text ?? answer.message ?? 'Unknown'}`
                )
                .join(' | ');

            throw new Error(
                `FinTS request failed for ${this.bankAbr}: ` +
                (errors || 'No bank error details available')
            );
        }

        return this.#saveBankingInformation(response);
    }

    async #handleDecoupledTan(initialResponse, withTan, reason) {
        let response = initialResponse;
        let tanReference = response.tanReference;

        if (!tanReference) {
            throw new Error('TAN required, but no tanReference was returned');
        }

        let tanText = `${this.bankAbr} requires TAN approval for ${reason}: ${response.tanChallenge}`;
        if (response.tanMediaName) {
            tanText += ` (${response.tanMediaName})`;
        }

        log.info(tanText);

        for (let poll = 1; poll <= this.tanMaxPolls; poll++) {
            log.progress('Waiting for TAN approval', poll, this.tanMaxPolls);

            await sleep(poll === 1 ? this.tanFirstPollWaitMs : this.tanPollIntervalMs);
            response = await withTan(tanReference);
            if (!response) {
                throw new Error('No response while waiting for TAN approval');
            }

            tanReference = response.tanReference ?? tanReference;

            if (!response.requiresTan) {
                if (!response.success) {
                    throw new Error(`TAN approval/request failed for ${this.bankAbr}`);
                }
                log.endProgress('Approval received!');
                return response;
            }
        }
        throw new Error('Confirmation timed out');
    }

    async getAccounts() {
        this.#checkConnection();
        let response = await this.client.config.bankingInformation.upd.bankAccounts;
        return response;
    }

    async getBalance(account) {
        this.#checkConnection();
        const response = await this.client.getAccountBalance(account.accountNumber);

        return this.#processRespone(
            response,
            ref => this.client.getAccountBalanceWithTan(ref),
            'Balance'
        );
    }

    async getStatements(account, from, to) {
        this.#checkConnection();
        const response = await this.client.getAccountStatements(account.accountNumber, from, to);

        return this.#processRespone(
            response,
            ref => this.client.getAccountStatementsWithTan(ref),
            'Transactions'
        );
    }

    #checkConnection() {
        if (!this.client) {
            throw new Error('FinTSHandler is not connected, call connected() first')
        }
    }

    async #saveBankingInformation(response) {
        if (response.bankingInformationUpdated) {
            log.debug('Updating saved banking informations');
            await this.saveCallback(this.#config.bankingInformation);
        }
        return response;
    }
}
/**
 * @file augain.c  Audio gain (ImpactOS: microfone E som recebido)
 *
 * Copyright (C) 2024 Juha Heinanen
 * ImpactOS: substitui o augain original (que so amplifica o microfone) por
 * uma versao com ganho tambem no audio que chega do outro lado.
 *
 * Config:
 *
 \verbatim
  augain            1.5    # microfone (o que o cliente ouve)
  augain_play       2.0    # som recebido (o que o vendedor ouve)
 \endverbatim
 *
 * Comandos (ao vivo, sem reiniciar): "augain <g>" e "augain_play <g>".
 *
 * Trava contra estouro: em cada quadro o ganho e reduzido ao maximo que nao
 * satura o pico, entao aumentar nunca distorce (so deixa de crescer).
 */

#include <stdlib.h>
#include <re.h>
#include <rem.h>
#include <baresip.h>


#define GAIN_MAX 8.0

struct augain_enc {
	struct aufilt_enc_st af;  /* base class */
};

struct augain_dec {
	struct aufilt_dec_st af;  /* base class */
};


static double gain = 1.0;       /* microfone */
static double gain_play = 1.0;  /* som recebido */


static void apply_gain(struct auframe *af, double g)
{
	unsigned int abs_sample, highest_abs_sample = 0;
	int16_t *sampv;
	double use = g;

	if (g == 1.0)
		return;

	sampv = af->sampv;

	for (size_t i=0; i<af->sampc; i++) {
		abs_sample = abs(sampv[i]);
		if (abs_sample > highest_abs_sample)
			highest_abs_sample = abs_sample;
	}

	if (highest_abs_sample > 0 && use > 32767.0 / highest_abs_sample)
		use = 32767.0 / highest_abs_sample;

	for (size_t i=0; i<af->sampc; i++)
		sampv[i] = (int16_t)(sampv[i] * use);
}


static void enc_destructor(void *arg)
{
	struct augain_enc *st = arg;

	list_unlink(&st->af.le);
}


static void dec_destructor(void *arg)
{
	struct augain_dec *st = arg;

	list_unlink(&st->af.le);
}


static int encode_update(struct aufilt_enc_st **stp, void **ctx,
			 const struct aufilt *af, struct aufilt_prm *prm,
			 const struct audio *au)
{
	struct augain_enc *st;
	(void)ctx;
	(void)af;
	(void)au;

	if (!stp || !prm)
		return EINVAL;

	if (*stp)
		return 0;

	if (prm->fmt != AUFMT_S16LE) {
		warning("augain: format not supported (%s)\n",
			aufmt_name(prm->fmt));
		return ENOTSUP;
	}

	st = mem_zalloc(sizeof(*st), enc_destructor);
	if (!st)
		return ENOMEM;

	*stp = (struct aufilt_enc_st *)st;

	return 0;
}


static int decode_update(struct aufilt_dec_st **stp, void **ctx,
			 const struct aufilt *af, struct aufilt_prm *prm,
			 const struct audio *au)
{
	struct augain_dec *st;
	(void)ctx;
	(void)af;
	(void)au;

	if (!stp || !prm)
		return EINVAL;

	if (*stp)
		return 0;

	if (prm->fmt != AUFMT_S16LE) {
		warning("augain: format not supported (%s)\n",
			aufmt_name(prm->fmt));
		return ENOTSUP;
	}

	st = mem_zalloc(sizeof(*st), dec_destructor);
	if (!st)
		return ENOMEM;

	*stp = (struct aufilt_dec_st *)st;

	return 0;
}


static int encode_frame(struct aufilt_enc_st *st, struct auframe *af)
{
	if (!st || !af || !af->sampv || !af->sampc)
		return EINVAL;

	apply_gain(af, gain);

	return 0;
}


static int decode_frame(struct aufilt_dec_st *st, struct auframe *af)
{
	if (!st || !af || !af->sampv || !af->sampc)
		return EINVAL;

	apply_gain(af, gain_play);

	return 0;
}


static struct aufilt augain = {
	.name    = "augain",
	.encupdh = encode_update,
	.ench    = encode_frame,
	.decupdh = decode_update,
	.dech    = decode_frame
};


static int parse_gain(const struct cmd_arg *carg, double *out)
{
	double g = 0.0;

	if (str_isset(carg->prm))
		g = strtod(carg->prm, NULL);

	if (g <= 0.0 || g > GAIN_MAX) {
		warning("augain: invalid gain value %s\n", carg->prm);
		return EINVAL;
	}

	*out = g;
	return 0;
}


static int cmd_augain(struct re_printf *pf, void *arg)
{
	int err;
	(void)pf;

	err = parse_gain(arg, &gain);
	if (!err)
		info("augain: new gain is %.2f\n", gain);

	return err;
}


static int cmd_augain_play(struct re_printf *pf, void *arg)
{
	int err;
	(void)pf;

	err = parse_gain(arg, &gain_play);
	if (!err)
		info("augain: new play gain is %.2f\n", gain_play);

	return err;
}


static const struct cmd cmdv[] = {
	{"augain",      0, CMD_PRM, "Set augain <gain>",      cmd_augain},
	{"augain_play", 0, CMD_PRM, "Set augain_play <gain>", cmd_augain_play},
};


static int module_init(void)
{
	aufilt_register(baresip_aufiltl(), &augain);

	conf_get_float(conf_cur(), "augain", &gain);
	conf_get_float(conf_cur(), "augain_play", &gain_play);

	info("augain: mic %.2f, play %.2f (ImpactOS)\n", gain, gain_play);

	return cmd_register(baresip_commands(), cmdv, RE_ARRAY_SIZE(cmdv));
}


static int module_close(void)
{
	aufilt_unregister(&augain);

	cmd_unregister(baresip_commands(), cmdv);

	return 0;
}


EXPORT_SYM const struct mod_export DECL_EXPORTS(augain) = {
	"augain",
	"filter",
	module_init,
	module_close
};
